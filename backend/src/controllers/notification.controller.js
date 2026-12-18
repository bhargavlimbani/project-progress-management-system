const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const { parsePagination, paginated } = require("../utils/pagination");
const { emitNotificationsRead } = require("../services/notification.service");
const {
  dispatchMultiChannel,
  retryDelivery,
  processFailedRetries,
} = require("../services/channelNotification.service");
const { getAccessibleProject } = require("../services/access.service");
const { logActivity } = require("../services/activityLog.service");
const { VISIBLE_USER } = require("../utils/visibility");

async function getNotifications(req, res, next) {
  try {
    const { id: userId, role } = req.user;
    let notifications;

    if (role === "STUDENT") {
      const student = await prisma.student.findUnique({ where: { id: userId } });
      if (!student) return res.json([]);
      notifications = await prisma.studentNotification.findMany({
        where: { studentId: student.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
    } else {
      notifications = await prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
    }

    res.json(notifications);
  } catch (err) { next(err); }
}

async function markAsRead(req, res, next) {
  try {
    const { id: userId, role } = req.user;
    const { ids } = req.body;

    if (role === "STUDENT") {
      const student = await prisma.student.findUnique({ where: { id: userId } });
      if (!student) return res.json({ message: "Done." });
      const where = { studentId: student.id, isRead: false };
      if (ids?.length) where.id = { in: ids };
      await prisma.studentNotification.updateMany({ where, data: { isRead: true } });
      emitNotificationsRead(student.id, ids || []);
    } else {
      const where = { userId, isRead: false };
      if (ids?.length) where.id = { in: ids };
      await prisma.notification.updateMany({ where, data: { isRead: true } });
      emitNotificationsRead(userId, ids || []);
    }

    res.json({ message: "Notifications marked as read." });
  } catch (err) { next(err); }
}

async function getUnreadCount(req, res, next) {
  try {
    const { id: userId, role } = req.user;
    let count;

    if (role === "STUDENT") {
      const student = await prisma.student.findUnique({ where: { id: userId } });
      count = student
        ? await prisma.studentNotification.count({ where: { studentId: student.id, isRead: false } })
        : 0;
    } else {
      count = await prisma.notification.count({ where: { userId, isRead: false } });
    }

    res.json({ count });
  } catch (err) { next(err); }
}

/**
 * Admin Notification Delivery Dashboard: list delivery logs with filters & status counts.
 */
const getDeliveryLogs = asyncHandler(async (req, res) => {
  const { page, limit, skip, take } = parsePagination(req.query);
  const { status, channel, notificationType, projectId, search, from, to } = req.query;

  const where = {};
  if (status) where.status = status;
  if (channel) where.channel = channel;
  if (notificationType) where.notificationType = notificationType;
  if (projectId) where.projectId = projectId;
  if (from || to) {
    where.createdAt = {
      ...(from && { gte: new Date(from) }),
      ...(to && { lte: new Date(to) }),
    };
  }
  if (search) {
    where.OR = [
      { recipient: { contains: search, mode: "insensitive" } },
      { recipientName: { contains: search, mode: "insensitive" } },
      { title: { contains: search, mode: "insensitive" } },
      { notificationType: { contains: search, mode: "insensitive" } },
      { dedupKey: { contains: search, mode: "insensitive" } },
    ];
  }

  const [items, total, groupedCounts] = await Promise.all([
    prisma.notificationDelivery.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    prisma.notificationDelivery.count({ where }),
    prisma.notificationDelivery.groupBy({
      by: ["status"],
      _count: { status: true },
    }),
  ]);

  const counts = { QUEUED: 0, PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 0 };
  for (const row of groupedCounts) {
    counts[row.status] = row._count.status;
  }

  res.json({
    ...paginated(items, total, { page, limit }),
    counts,
  });
});

/**
 * Retry a failed/skipped delivery (or authorized admin resend with force: true).
 */
const retryDeliveryLog = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const force = Boolean(req.body?.force);

  const result = await retryDelivery(id, { force, actorUserId: req.user.id });
  if (result.notFound) throw ApiError.notFound(result.message);
  if (result.limitReached) throw ApiError.badRequest(result.message);
  if (result.skipped) {
    return res.json({ message: result.reason, delivery: result.delivery, skipped: true });
  }

  await logActivity({
    userId: req.user.id,
    action: force ? "NOTIFICATION_RESENT" : "NOTIFICATION_RETRIED",
    entityType: "NotificationDelivery",
    entityId: id,
    metadata: { status: result.delivery?.status, channel: result.delivery?.channel },
  });

  res.json({
    message: `Delivery status: ${result.delivery?.status}`,
    delivery: result.delivery,
  });
});

/**
 * Batch retry all eligible failed deliveries (bounded by maxRetries).
 */
const retryAllFailed = asyncHandler(async (req, res) => {
  const summary = await processFailedRetries({ limit: 50 });
  res.json({ message: `Processed ${summary.retried} failed deliveries.`, ...summary });
});

/**
 * Manually trigger reminder sweep (24h/1h presentations & meetings, milestones, retries).
 */
const runRemindersNow = asyncHandler(async (req, res) => {
  const { runReminderSweep } = require("../services/riskMonitor.service");
  const summary = await runReminderSweep();
  res.json({ message: "Reminder sweep completed.", ...summary });
});

/**
 * Broadcast an important announcement to authorized recipients.
 * - ADMIN may target ALL, STUDENTS, FACULTY, MENTORS, a subjectId, or a projectId.
 * - FACULTY may target only a specific projectId or subjectId assigned to them.
 */
const sendAnnouncement = asyncHandler(async (req, res) => {
  const { title, body, targetRole = "ALL", subjectId, projectId, sendEmail = true } = req.body;
  if (!title?.trim() || !body?.trim()) {
    throw ApiError.badRequest("Announcement title and message are required.");
  }

  const callerRole = req.user.role;
  const sender = await prisma.user.findUnique({ where: { id: req.user.id }, select: { name: true } });
  const senderName = sender?.name || callerRole;

  let recipients = [];

  if (projectId) {
    const project = await getAccessibleProject(req.user, projectId, {
      members: { include: { student: true } },
      faculty: { include: { user: true } },
      mentor: { include: { user: true } },
    });
    if (!project) throw ApiError.notFound("Project not found or not accessible.");

    recipients.push(
      ...project.members.map((m) => ({
        id: m.student.id,
        studentId: m.student.id,
        name: m.student.name,
        email: m.student.email,
        mobile: m.student.mobile,
        whatsappConsent: m.student.whatsappConsent,
        isStudent: true,
        link: `/student/projects/${projectId}`,
      }))
    );
    if (project.mentor?.user && project.mentor.userId !== req.user.id) {
      recipients.push({
        id: project.mentor.userId,
        userId: project.mentor.userId,
        name: project.mentor.user.name,
        email: project.mentor.user.email,
        mobile: project.mentor.mobile,
        role: "MENTOR",
        whatsappConsent: project.mentor.user.whatsappConsent,
        link: `/mentor/projects/${projectId}`,
      });
    }
  } else if (subjectId) {
    if (callerRole === "FACULTY") {
      const fac = await prisma.faculty.findUnique({ where: { userId: req.user.id } });
      const assigned = fac
        ? await prisma.facultySubject.findUnique({
            where: { facultyId_subjectId: { facultyId: fac.id, subjectId } },
          })
        : null;
      if (!assigned) {
        throw ApiError.forbidden("You can only send subject announcements for your assigned subjects.");
      }
    }

    const projects = await prisma.project.findMany({
      where: { subjectId },
      include: { members: { include: { student: true } } },
    });
    const seen = new Set();
    for (const p of projects) {
      for (const m of p.members) {
        if (seen.has(m.studentId)) continue;
        seen.add(m.studentId);
        recipients.push({
          id: m.student.id,
          studentId: m.student.id,
          name: m.student.name,
          email: m.student.email,
          mobile: m.student.mobile,
          whatsappConsent: m.student.whatsappConsent,
          isStudent: true,
          link: `/student/notifications`,
        });
      }
    }
  } else {
    if (callerRole !== "ADMIN") {
      throw ApiError.forbidden("Only administrators can broadcast institution-wide announcements.");
    }

    if (targetRole === "ALL" || targetRole === "STUDENTS") {
      const students = await prisma.student.findMany({
        where: { isActive: true },
        select: { id: true, name: true, email: true, mobile: true, whatsappConsent: true },
      });
      recipients.push(
        ...students.map((s) => ({
          ...s,
          studentId: s.id,
          isStudent: true,
          link: "/student/notifications",
        }))
      );
    }

    if (targetRole === "ALL" || targetRole === "FACULTY" || targetRole === "MENTORS") {
      const roleFilter =
        targetRole === "FACULTY"
          ? { role: "FACULTY" }
          : targetRole === "MENTORS"
            ? { role: "MENTOR" }
            : { role: { in: ["FACULTY", "MENTOR", "ADMIN"] } };

      const users = await prisma.user.findMany({
        where: { isActive: true, ...VISIBLE_USER, ...roleFilter },
        include: {
          faculty: { select: { mobile: true } },
          mentor: { select: { mobile: true } },
        },
      });

      recipients.push(
        ...users
          .filter((u) => u.id !== req.user.id)
          .map((u) => ({
            id: u.id,
            userId: u.id,
            name: u.name,
            email: u.email,
            mobile: u.faculty?.mobile || u.mentor?.mobile,
            role: u.role,
            whatsappConsent: u.whatsappConsent,
            link: `/${u.role.toLowerCase()}/notifications`,
          }))
      );
    }
  }

  const eventId = `ann-${Date.now()}`;
  const channels = sendEmail ? ["IN_APP", "EMAIL"] : ["IN_APP"];
  let deliveredCount = 0;

  for (const r of recipients) {
    await dispatchMultiChannel({
      dedupKey: `announcement-${eventId}-${r.id}`,
      channels,
      recipient: r,
      title: title.trim(),
      body: body.trim(),
      link: r.link || "/notifications",
      emailTemplate: "announcement",
      emailData: {
        title: title.trim(),
        message: body.trim(),
        senderName,
      },
      metadata: {
        notificationType: "ANNOUNCEMENT",
        eventId,
        projectId: projectId || null,
        subjectId: subjectId || null,
        targetRole,
      },
    });
    deliveredCount += 1;
  }

  await logActivity({
    userId: req.user.id,
    projectId: projectId || null,
    action: "ANNOUNCEMENT_SENT",
    entityType: "Notification",
    entityId: eventId,
    metadata: { title: title.trim(), targetRole, recipientCount: deliveredCount },
  });

  res.status(201).json({
    message: `Announcement dispatched to ${deliveredCount} recipient(s).`,
    recipientCount: deliveredCount,
    eventId,
  });
});

module.exports = {
  getNotifications,
  markAsRead,
  getUnreadCount,
  getDeliveryLogs,
  retryDeliveryLog,
  retryAllFailed,
  runRemindersNow,
  sendAnnouncement,
};
