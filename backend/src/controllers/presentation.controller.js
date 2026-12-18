const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const { parsePagination, paginated } = require("../utils/pagination");
const { dispatchMultiChannel, cancelOutdatedReminders } = require("../services/channelNotification.service");
const { logActivity } = require("../services/activityLog.service");
const { scopeProjectWhere } = require("../services/access.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");

const projectInclude = {
  project: {
    include: {
      subject: { select: { id: true, name: true, code: true } },
      domain: { select: { id: true, name: true } },
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
      mentor: { include: { user: { select: SAFE_USER_SELECT } } },
    },
  },
  faculty: { include: { user: { select: SAFE_USER_SELECT } } },
};

async function notifyPresentationParticipants(project, { dedupPrefix, title, body, actionLabel, scheduledAt, venue, presentationId }) {
  const tz = "Asia/Kolkata";
  const scheduledAtLabel = scheduledAt ? new Date(scheduledAt).toLocaleString("en-IN", { timeZone: tz }) : null;

  const recipients = [
    ...(project.members || []).map((m) => ({
      id: m.student.id,
      studentId: m.student.id,
      name: m.student.name,
      email: m.student.email,
      mobile: m.student.mobile,
      whatsappConsent: m.student.whatsappConsent,
      isStudent: true,
      link: `/student/projects/${project.id}?tab=presentation`,
    })),
    ...(project.mentor?.user
      ? [{
          id: project.mentor.userId,
          userId: project.mentor.userId,
          name: project.mentor.user.name,
          email: project.mentor.user.email,
          mobile: project.mentor.mobile,
          role: "MENTOR",
          whatsappConsent: project.mentor.user.whatsappConsent,
          link: `/mentor/projects/${project.id}?tab=presentation`,
        }]
      : []),
  ];

  for (const r of recipients) {
    await dispatchMultiChannel({
      dedupKey: `${dedupPrefix}-${r.id}`,
      channels: ["IN_APP", "EMAIL"],
      recipient: r,
      title,
      body,
      link: r.link,
      emailTemplate: "presentationEvent",
      emailData: {
        title,
        projectTitle: project.title,
        scheduledAtLabel,
        venue,
        actionLabel,
      },
      metadata: {
        notificationType: "PRESENTATION_SCHEDULED",
        presentationId,
        eventId: presentationId,
        projectId: project.id,
      },
    });
  }
}

const getPresentations = asyncHandler(async (req, res) => {
  const { page, limit, skip, take } = parsePagination(req.query);
  const { upcoming, type, projectId } = req.query;

  const where = { project: await scopeProjectWhere(req.user) };
  if (projectId) where.projectId = projectId;
  if (type) where.type = type;
  if (upcoming === "true") where.scheduledAt = { gte: new Date() };

  const [items, total] = await Promise.all([
    prisma.presentation.findMany({
      where,
      include: projectInclude,
      orderBy: { scheduledAt: upcoming === "true" ? "asc" : "desc" },
      skip,
      take,
    }),
    prisma.presentation.count({ where }),
  ]);

  res.json(paginated(items, total, { page, limit }));
});

const getPresentationById = asyncHandler(async (req, res) => {
  const presentation = await prisma.presentation.findFirst({
    where: { id: req.params.id, project: await scopeProjectWhere(req.user) },
    include: projectInclude,
  });
  if (!presentation) throw ApiError.notFound("Presentation not found.");
  res.json(presentation);
});

const createPresentation = asyncHandler(async (req, res) => {
  const { projectId, title, scheduledAt, timeZone, venue, panelMembers, type, notes } = req.body;

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      faculty: true,
      members: { include: { student: true } },
      mentor: { include: { user: true } },
    },
  });
  if (!project) throw ApiError.notFound("Project not found or not accessible.");

  const faculty = req.user.role === "FACULTY"
    ? await prisma.faculty.findUnique({ where: { userId: req.user.id } })
    : null;
  if (req.user.role === "FACULTY" && (!faculty || project.facultyId !== faculty.id)) {
    throw ApiError.forbidden("You can only schedule presentations for your own projects.");
  }

  const facultyId = faculty?.id || project.facultyId;

  const presentation = await prisma.$transaction(async (tx) => {
    const created = await tx.presentation.create({
      data: {
        projectId,
        facultyId,
        title,
        scheduledAt: new Date(scheduledAt),
        timeZone: timeZone || "Asia/Kolkata",
        venue: venue || null,
        panelMembers: panelMembers || null,
        type: type || "INTERNAL",
        notes: notes || null,
      },
      include: projectInclude,
    });

    if (!["COMPLETED", "ARCHIVED", "REJECTED"].includes(project.status)) {
      await tx.project.update({
        where: { id: projectId },
        data: { status: "PRESENTATION_SCHEDULED" },
      });
    }

    return created;
  });

  await notifyPresentationParticipants(project, {
    dedupPrefix: `presentation-created-${presentation.id}`,
    title: "Presentation / Review Scheduled",
    body: `"${title}" is scheduled for ${new Date(scheduledAt).toLocaleString("en-IN", { timeZone: timeZone || "Asia/Kolkata" })}${
      venue ? ` at ${venue}` : ""
    }.`,
    actionLabel: "Scheduled",
    scheduledAt,
    venue,
    presentationId: presentation.id,
  });

  await logActivity({
    userId: req.user.id,
    projectId,
    action: "PRESENTATION_SCHEDULED",
    entityType: "Presentation",
    entityId: presentation.id,
  });

  res.status(201).json(presentation);
});

const updatePresentation = asyncHandler(async (req, res) => {
  const { title, scheduledAt, timeZone, venue, panelMembers, type, notes } = req.body;

  const scope = await scopeProjectWhere(req.user);
  const existing = await prisma.presentation.findFirst({
    where: { id: req.params.id, project: scope },
    include: {
      project: {
        include: {
          members: { include: { student: true } },
          mentor: { include: { user: true } },
        },
      },
    },
  });
  if (!existing) throw ApiError.notFound("Presentation not found or not accessible.");

  const rescheduled =
    scheduledAt && new Date(scheduledAt).getTime() !== existing.scheduledAt.getTime();
  const venueChanged = venue !== undefined && venue !== existing.venue;

  const presentation = await prisma.presentation.update({
    where: { id: req.params.id },
    data: {
      ...(title && { title }),
      ...(scheduledAt && { scheduledAt: new Date(scheduledAt) }),
      ...(timeZone && { timeZone }),
      ...(venue !== undefined && { venue }),
      ...(panelMembers !== undefined && { panelMembers }),
      ...(type && { type }),
      ...(notes !== undefined && { notes }),
      ...(rescheduled && { reminder24hSentAt: null, reminder1hSentAt: null }),
    },
    include: projectInclude,
  });

  if (rescheduled || venueChanged) {
    if (rescheduled) {
      await cancelOutdatedReminders({ eventId: presentation.id, reason: "Presentation rescheduled" });
    }
    await notifyPresentationParticipants(existing.project, {
      dedupPrefix: `presentation-rescheduled-${presentation.id}-${presentation.scheduledAt.getTime()}`,
      title: "Presentation / Review Rescheduled",
      body: `"${presentation.title}" now takes place on ${presentation.scheduledAt.toLocaleString("en-IN", { timeZone: presentation.timeZone || "Asia/Kolkata" })}${
        presentation.venue ? ` at ${presentation.venue}` : ""
      }.`,
      actionLabel: "Rescheduled",
      scheduledAt: presentation.scheduledAt,
      venue: presentation.venue,
      presentationId: presentation.id,
    });
  }

  res.json(presentation);
});

const deletePresentation = asyncHandler(async (req, res) => {
  const scope = await scopeProjectWhere(req.user);
  const existing = await prisma.presentation.findFirst({
    where: { id: req.params.id, project: scope },
    include: {
      project: {
        include: {
          members: { include: { student: true } },
          mentor: { include: { user: true } },
        },
      },
    },
  });
  if (!existing) throw ApiError.notFound("Presentation not found or not accessible.");

  await cancelOutdatedReminders({ eventId: existing.id, reason: "Presentation cancelled" });
  await prisma.presentation.delete({ where: { id: req.params.id } });

  await notifyPresentationParticipants(existing.project, {
    dedupPrefix: `presentation-cancelled-${existing.id}`,
    title: "Presentation / Review Cancelled",
    body: `Scheduled review "${existing.title}" for "${existing.project.title}" has been cancelled.`,
    actionLabel: "Cancelled",
    scheduledAt: null,
    venue: null,
    presentationId: existing.id,
  });

  res.json({ message: "Presentation cancelled." });
});

module.exports = {
  getPresentations,
  getPresentationById,
  createPresentation,
  updatePresentation,
  deletePresentation,
};
