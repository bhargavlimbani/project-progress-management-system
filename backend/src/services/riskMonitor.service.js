const prisma = require("../config/prisma");
const { calculateProgress } = require("./progress.service");
const { dispatchMultiChannel, processFailedRetries } = require("./channelNotification.service");
const { env } = require("../config/env");

/**
 * The system's core promise (spec §3): it is not enough to know whether a
 * project finished — we need to know whether it progressed each week.
 *
 * This module runs expected-vs-actual sweeps, staff digests, and configurable
 * multi-channel reminders (24h/1h presentations & meetings, milestone deadlines,
 * and weekly progress deadlines).
 */

const ACTIVE_STATUSES = [
  "IN_PROGRESS",
  "MENTOR_ASSIGNED",
  "SRS_APPROVED",
  "PROBLEM_STATEMENT_PENDING",
  "SRS_PENDING",
  "AT_RISK",
  "DELAYED",
];

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

async function getReminderSettings() {
  const defaults = {
    REMINDER_24H_ENABLED: true,
    REMINDER_1H_ENABLED: true,
    REMINDER_MEETINGS_ENABLED: true,
    REMINDER_MILESTONES_ENABLED: true,
    REMINDER_WEEKLY_ENABLED: true,
    MILESTONE_REMINDER_HOURS: 48,
  };
  try {
    const rows = await prisma.systemSetting.findMany({
      where: { key: { in: Object.keys(defaults) } },
    });
    for (const r of rows) {
      if (r.key === "MILESTONE_REMINDER_HOURS") {
        const hrs = Number(r.value);
        if (Number.isFinite(hrs) && hrs > 0) defaults[r.key] = hrs;
      } else {
        defaults[r.key] = r.value !== "false";
      }
    }
  } catch {
    // Fall back to defaults cleanly
  }
  return defaults;
}

/**
 * Which week a project is in, derived from its start date rather than a
 * counter someone has to remember to increment.
 */
function weekFromStartDate(startDate, durationWeeks) {
  if (!startDate) return null;
  const elapsed = Date.now() - new Date(startDate).getTime();
  if (elapsed < 0) return 0;
  return Math.min(durationWeeks, Math.floor(elapsed / MS_PER_WEEK) + 1);
}

/**
 * Recalculate progress and risk for every active project.
 */
async function sweepProjects() {
  const projects = await prisma.project.findMany({
    where: { status: { in: ACTIVE_STATUSES } },
    include: { subject: true },
  });

  const summary = { scanned: 0, weekAdvanced: 0, atRisk: 0, delayed: 0, onTrack: 0 };

  for (const project of projects) {
    summary.scanned += 1;

    const durationWeeks = project.subject?.durationWeeks || 12;
    const derivedWeek = weekFromStartDate(project.startDate, durationWeeks);
    if (derivedWeek !== null && derivedWeek !== project.currentWeek) {
      await prisma.project.update({
        where: { id: project.id },
        data: { currentWeek: derivedWeek },
      });
      summary.weekAdvanced += 1;
    }

    await calculateProgress(project.id);

    const updated = await prisma.project.findUnique({
      where: { id: project.id },
      select: { status: true },
    });

    if (updated?.status === "AT_RISK") summary.atRisk += 1;
    else if (updated?.status === "DELAYED") summary.delayed += 1;
    else summary.onTrack += 1;
  }

  return summary;
}

/**
 * Remind students who have not submitted progress for the week their project
 * is currently in. Deduplicated per (project, week, student).
 */
async function sendWeeklyReminders() {
  const cfg = await getReminderSettings();
  if (!cfg.REMINDER_WEEKLY_ENABLED) {
    return { remindersSent: 0, skipped: "Weekly reminders disabled in settings" };
  }

  const projects = await prisma.project.findMany({
    where: { status: { in: ACTIVE_STATUSES }, currentWeek: { gt: 0 } },
    include: {
      subject: true,
      members: { include: { student: true } },
      weeklyProgress: { select: { weekNumber: true, studentId: true } },
    },
  });

  let sent = 0;

  for (const project of projects) {
    const submittedThisWeek = new Set(
      project.weeklyProgress
        .filter((wp) => wp.weekNumber === project.currentWeek)
        .map((wp) => wp.studentId)
    );

    for (const member of project.members) {
      if (submittedThisWeek.has(member.studentId)) continue;

      const student = member.student;
      await dispatchMultiChannel({
        dedupKey: `weekly-reminder-${project.id}-w${project.currentWeek}-${student.id}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: student.id,
          studentId: student.id,
          name: student.name,
          email: student.email,
          mobile: student.mobile,
          whatsappConsent: student.whatsappConsent,
          isStudent: true,
        },
        title: `Week ${project.currentWeek} progress is due`,
        body: `Submit your Week ${project.currentWeek} update for "${project.title}" with evidence attached.`,
        link: `/student/projects/${project.id}?tab=progress`,
        emailTemplate: "weeklyReminder",
        emailData: {
          weekNumber: project.currentWeek,
          projectTitle: project.title,
          dueLabel: "this week",
        },
        metadata: {
          notificationType: "WEEKLY_PROGRESS_REMINDER",
          projectId: project.id,
          weekNumber: project.currentWeek,
        },
      });

      sent += 1;
    }
  }

  return { remindersSent: sent };
}

/**
 * Digest emails for staff: mentors get their pending review count, faculty
 * get their at-risk count. Deduplicated per user per day.
 */
async function sendStaffDigests() {
  const result = { mentorDigests: 0, facultyDigests: 0 };
  const dateKey = new Date().toISOString().slice(0, 10);

  const mentors = await prisma.mentor.findMany({ include: { user: true } });
  for (const mentor of mentors) {
    const pending = await prisma.weeklyProgress.count({
      where: {
        project: { mentorId: mentor.id },
        reviews: { none: { mentorId: { not: null } } },
      },
    });
    if (pending === 0) continue;

    await dispatchMultiChannel({
      dedupKey: `mentor-digest-${mentor.id}-${dateKey}`,
      channels: ["IN_APP", "EMAIL"],
      recipient: {
        id: mentor.userId,
        userId: mentor.userId,
        name: mentor.user.name,
        email: mentor.user.email,
        mobile: mentor.mobile,
        role: "MENTOR",
        whatsappConsent: mentor.user.whatsappConsent,
      },
      title: "Weekly reviews pending",
      body: `${pending} weekly submission${pending === 1 ? "" : "s"} awaiting your review.`,
      link: "/mentor/weekly-reviews",
      emailTemplate: "pendingReviews",
      emailData: { count: pending },
      metadata: { notificationType: "GENERAL" },
    });
    result.mentorDigests += 1;
  }

  const faculty = await prisma.faculty.findMany({ include: { user: true } });
  for (const f of faculty) {
    const atRisk = await prisma.project.count({
      where: { facultyId: f.id, status: { in: ["AT_RISK", "DELAYED"] } },
    });
    if (atRisk === 0) continue;

    await dispatchMultiChannel({
      dedupKey: `faculty-digest-${f.id}-${dateKey}`,
      channels: ["IN_APP", "EMAIL"],
      recipient: {
        id: f.userId,
        userId: f.userId,
        name: f.user.name,
        email: f.user.email,
        mobile: f.mobile,
        role: "FACULTY",
        whatsappConsent: f.user.whatsappConsent,
      },
      title: "Projects need attention",
      body: `${atRisk} of your projects ${atRisk === 1 ? "is" : "are"} at risk or delayed.`,
      link: "/faculty/projects?status=AT_RISK",
      emailTemplate: "atRiskDigest",
      emailData: { count: atRisk },
      metadata: { notificationType: "PROJECT_AT_RISK" },
    });
    result.facultyDigests += 1;
  }

  return result;
}

/**
 * Send milestone deadline reminders for deadlines arriving within configured hours (default 48h).
 */
async function sendMilestoneDeadlineReminders() {
  const cfg = await getReminderSettings();
  if (!cfg.REMINDER_MILESTONES_ENABLED) {
    return { milestoneRemindersSent: 0, skipped: "Milestone reminders disabled" };
  }

  const now = new Date();
  const windowEnd = new Date(now.getTime() + cfg.MILESTONE_REMINDER_HOURS * 60 * 60 * 1000);

  const upcomingMilestones = await prisma.milestone.findMany({
    where: {
      status: { not: "APPROVED" },
      endDate: { gte: now, lte: windowEnd },
      reminderSentAt: null,
    },
    include: {
      project: {
        include: {
          members: { include: { student: true } },
        },
      },
    },
  });

  let count = 0;
  for (const ms of upcomingMilestones) {
    const formattedDate = new Date(ms.endDate).toLocaleDateString("en-IN", {
      timeZone: ms.timeZone || "Asia/Kolkata",
    });

    for (const member of ms.project.members) {
      await dispatchMultiChannel({
        dedupKey: `milestone-deadline-${ms.endDate.getTime()}-${ms.id}-${member.student.id}`,
        channels: ["IN_APP", "EMAIL", "WHATSAPP"],
        recipient: {
          id: member.student.id,
          studentId: member.student.id,
          name: member.student.name,
          email: member.student.email,
          mobile: member.student.mobile,
          whatsappConsent: member.student.whatsappConsent,
          isStudent: true,
        },
        title: "Deadline Approaching: Project Milestone",
        body: `Milestone "${ms.title}" for "${ms.project.title}" is due on ${formattedDate}. Please submit your progress and evidence on time.`,
        link: `/student/projects/${ms.projectId}?tab=timeline`,
        emailTemplate: "milestoneReminder",
        emailData: {
          milestoneTitle: ms.title,
          projectTitle: ms.project.title,
          dueDateLabel: formattedDate,
        },
        metadata: {
          notificationType: "DEADLINE_APPROACHING",
          milestoneId: ms.id,
          eventId: ms.id,
          projectId: ms.projectId,
        },
      });
    }

    await prisma.milestone.update({
      where: { id: ms.id },
      data: { reminderSentAt: new Date() },
    });
    count++;
  }

  return { milestoneRemindersSent: count };
}

/**
 * Send 24-hour and 1-hour reminders before scheduled presentations / project reviews.
 * Dedup keys include presentation scheduledAt timestamp so reschedules trigger cleanly.
 */
async function sendUpcomingPresentationReminders() {
  const cfg = await getReminderSettings();
  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const in1h = new Date(now.getTime() + 60 * 60 * 1000);

  let sent24h = 0;
  let sent1h = 0;

  if (cfg.REMINDER_24H_ENABLED) {
    const due24h = await prisma.presentation.findMany({
      where: {
        scheduledAt: { gte: now, lte: in24h },
        reminder24hSentAt: null,
      },
      include: {
        project: {
          include: {
            members: { include: { student: true } },
            faculty: { include: { user: true } },
            mentor: { include: { user: true } },
          },
        },
      },
    });

    for (const pres of due24h) {
      const tz = pres.timeZone || "Asia/Kolkata";
      const whenLabel = new Date(pres.scheduledAt).toLocaleString("en-IN", { timeZone: tz });
      const ts = new Date(pres.scheduledAt).getTime();

      const recipients = [
        ...pres.project.members.map((m) => ({
          ...m.student,
          studentId: m.student.id,
          isStudent: true,
        })),
        ...(pres.project.faculty?.user
          ? [{
              id: pres.project.faculty.userId,
              userId: pres.project.faculty.userId,
              name: pres.project.faculty.user.name,
              email: pres.project.faculty.user.email,
              mobile: pres.project.faculty.mobile,
              role: "FACULTY",
              whatsappConsent: pres.project.faculty.user.whatsappConsent,
            }]
          : []),
      ];

      for (const r of recipients) {
        await dispatchMultiChannel({
          dedupKey: `presentation-reminder-24h-${pres.id}-${ts}-${r.id}`,
          channels: ["IN_APP", "EMAIL"],
          recipient: r,
          title: `24h Reminder: ${pres.title}`,
          body: `Project review "${pres.title}" for "${pres.project.title}" is scheduled in ~24 hours (${whenLabel})${pres.venue ? ` at ${pres.venue}` : ""}.`,
          link: `/projects/${pres.projectId}?tab=presentation`,
          emailTemplate: "presentationEvent",
          emailData: {
            title: pres.title,
            projectTitle: pres.project.title,
            scheduledAtLabel: whenLabel,
            venue: pres.venue,
            actionLabel: "24-Hour Reminder",
          },
          metadata: {
            notificationType: "PRESENTATION_REMINDER",
            presentationId: pres.id,
            eventId: pres.id,
            projectId: pres.projectId,
          },
        });
      }

      await prisma.presentation.update({
        where: { id: pres.id },
        data: { reminder24hSentAt: new Date() },
      });
      sent24h += 1;
    }
  }

  if (cfg.REMINDER_1H_ENABLED) {
    const due1h = await prisma.presentation.findMany({
      where: {
        scheduledAt: { gte: now, lte: in1h },
        reminder1hSentAt: null,
      },
      include: {
        project: {
          include: {
            members: { include: { student: true } },
            faculty: { include: { user: true } },
          },
        },
      },
    });

    for (const pres of due1h) {
      const tz = pres.timeZone || "Asia/Kolkata";
      const whenLabel = new Date(pres.scheduledAt).toLocaleString("en-IN", { timeZone: tz });
      const ts = new Date(pres.scheduledAt).getTime();

      const recipients = [
        ...pres.project.members.map((m) => ({
          ...m.student,
          studentId: m.student.id,
          isStudent: true,
        })),
        ...(pres.project.faculty?.user
          ? [{
              id: pres.project.faculty.userId,
              userId: pres.project.faculty.userId,
              name: pres.project.faculty.user.name,
              email: pres.project.faculty.user.email,
              mobile: pres.project.faculty.mobile,
              role: "FACULTY",
              whatsappConsent: pres.project.faculty.user.whatsappConsent,
            }]
          : []),
      ];

      for (const r of recipients) {
        await dispatchMultiChannel({
          dedupKey: `presentation-reminder-1h-${pres.id}-${ts}-${r.id}`,
          channels: ["IN_APP", "EMAIL"],
          recipient: r,
          title: `1h Reminder: ${pres.title}`,
          body: `Project review "${pres.title}" for "${pres.project.title}" starts within 1 hour (${whenLabel})${pres.venue ? ` at ${pres.venue}` : ""}.`,
          link: `/projects/${pres.projectId}?tab=presentation`,
          emailTemplate: "presentationEvent",
          emailData: {
            title: pres.title,
            projectTitle: pres.project.title,
            scheduledAtLabel: whenLabel,
            venue: pres.venue,
            actionLabel: "1-Hour Reminder",
          },
          metadata: {
            notificationType: "PRESENTATION_REMINDER",
            presentationId: pres.id,
            eventId: pres.id,
            projectId: pres.projectId,
          },
        });
      }

      await prisma.presentation.update({
        where: { id: pres.id },
        data: { reminder1hSentAt: new Date() },
      });
      sent1h += 1;
    }
  }

  return { sent24h, sent1h };
}

/**
 * Frequent reminder & retry sweep (24h/1h presentations, 24h/1h meetings, milestone deadlines, failed retries).
 */
async function runReminderSweep() {
  const cfg = await getReminderSettings();
  const milestoneReminders = await sendMilestoneDeadlineReminders().catch(() => ({ milestoneRemindersSent: 0 }));
  const presentationReminders = await sendUpcomingPresentationReminders().catch(() => ({ sent24h: 0, sent1h: 0 }));

  let meetingReminders = { remindersSent: 0, reminders1hSent: 0 };
  if (cfg.REMINDER_MEETINGS_ENABLED) {
    const { sendUpcomingMeetingReminders } = require("../controllers/meeting.controller");
    meetingReminders = await sendUpcomingMeetingReminders(cfg).catch(() => ({
      remindersSent: 0,
      reminders1hSent: 0,
    }));
  }

  const retries = await processFailedRetries().catch(() => ({ scanned: 0, retried: 0, succeeded: 0 }));

  return {
    ...milestoneReminders,
    presentationReminders24h: presentationReminders.sent24h,
    presentationReminders1h: presentationReminders.sent1h,
    meetingReminders24h: meetingReminders.remindersSent,
    meetingReminders1h: meetingReminders.reminders1hSent || 0,
    retries,
    ranAt: new Date().toISOString(),
  };
}

/** Run everything — used by the daily timer and the admin trigger. */
async function runDailyMonitor() {
  const sweep = await sweepProjects();
  const digests = await sendStaffDigests();
  const reminders = await runReminderSweep();

  return {
    ...sweep,
    ...digests,
    ...reminders,
    meetingRemindersSent: reminders.meetingReminders24h,
    ranAt: new Date().toISOString(),
  };
}

/**
 * Start the in-process daily monitor and 15-minute reminder sweep timers.
 */
function startMonitorSchedule() {
  const DAY = 24 * 60 * 60 * 1000;
  const REMINDER_INTERVAL = Math.max(1, env.reminders.pollMinutes || 15) * 60 * 1000;

  const bootTimer = setTimeout(() => {
    runDailyMonitor().catch((err) => console.error("Risk monitor failed:", err.message));
  }, 60 * 1000);

  const dailyTimer = setInterval(() => {
    runDailyMonitor().catch((err) => console.error("Risk monitor failed:", err.message));
  }, DAY);

  const reminderTimer = setInterval(() => {
    runReminderSweep().catch((err) => console.error("Reminder sweep failed:", err.message));
  }, REMINDER_INTERVAL);

  bootTimer.unref?.();
  dailyTimer.unref?.();
  reminderTimer.unref?.();

  return () => {
    clearTimeout(bootTimer);
    clearInterval(dailyTimer);
    clearInterval(reminderTimer);
  };
}

module.exports = {
  sweepProjects,
  sendWeeklyReminders,
  sendStaffDigests,
  sendMilestoneDeadlineReminders,
  sendUpcomingPresentationReminders,
  runReminderSweep,
  runDailyMonitor,
  startMonitorSchedule,
  weekFromStartDate,
  getReminderSettings,
};
