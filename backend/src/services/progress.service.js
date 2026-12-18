const prisma = require("../config/prisma");
const { dispatchMultiChannel } = require("./channelNotification.service");

/**
 * Recalculate a project's overall progress based on
 * approved weekly submissions and milestone weights.
 */
async function calculateProgress(projectId) {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        milestones: true,
        weeklyProgress: {
          include: { reviews: true },
        },
        subject: true,
        members: { include: { student: true } },
        faculty: { include: { user: true } },
        mentor: { include: { user: true } },
      },
    });

    if (!project) return 0;

    const totalWeeks = project.subject?.durationWeeks || 12;
    const milestones = project.milestones;

    let progress = 0;

    if (milestones.length > 0) {
      // Weighted milestone progress
      const totalWeight = milestones.reduce((sum, m) => sum + m.weight, 0);
      if (totalWeight > 0) {
        const completedWeight = milestones
          .filter((m) => m.status === "APPROVED")
          .reduce((sum, m) => sum + m.weight, 0);
        progress = (completedWeight / totalWeight) * 100;
      }
    } else {
      // Weekly progress count
      const approvedWeeks = project.weeklyProgress.filter((wp) =>
        wp.reviews.some((r) => r.status === "APPROVED" && r.facultyId)
      ).length;
      progress = totalWeeks > 0 ? (approvedWeeks / totalWeeks) * 100 : 0;
    }

    progress = Math.min(Math.round(progress * 10) / 10, 100);

    // Detect risk/delay
    const currentWeek = project.currentWeek;
    const expectedProgress = (currentWeek / totalWeeks) * 100;
    let newStatus = project.status;

    const activeStatuses = [
      "IN_PROGRESS", "MENTOR_ASSIGNED", "SRS_APPROVED",
      "PROBLEM_STATEMENT_PENDING", "SRS_PENDING", "AT_RISK", "DELAYED",
    ];

    if (activeStatuses.includes(project.status)) {
      if (progress < expectedProgress - 30) {
        newStatus = "DELAYED";
      } else if (progress < expectedProgress - 15) {
        newStatus = "AT_RISK";
      } else {
        newStatus = "IN_PROGRESS";
      }
    }

    await prisma.project.update({
      where: { id: projectId },
      data: { progress, status: newStatus },
    });

    // Send at-risk/delayed multi-channel notifications
    if (
      (newStatus === "AT_RISK" && project.status !== "AT_RISK") ||
      (newStatus === "DELAYED" && project.status !== "DELAYED")
    ) {
      const isDelayed = newStatus === "DELAYED";
      const notifType = isDelayed ? "PROJECT_DELAYED" : "PROJECT_AT_RISK";
      const title = isDelayed ? "Project Delayed" : "Project At Risk";
      const body = isDelayed
        ? `Project "${project.title}" is significantly behind schedule (${progress}% complete). Immediate action is recommended.`
        : `Project "${project.title}" is falling behind schedule (${progress}% complete).`;
      const dateKey = new Date().toISOString().slice(0, 10);

      const recipients = [
        ...(project.members || []).map((m) => ({
          id: m.student.id,
          studentId: m.student.id,
          name: m.student.name,
          email: m.student.email,
          mobile: m.student.mobile,
          whatsappConsent: m.student.whatsappConsent,
          isStudent: true,
          link: `/student/projects/${projectId}`,
        })),
        ...(project.faculty?.user
          ? [{
              id: project.faculty.userId,
              userId: project.faculty.userId,
              name: project.faculty.user.name,
              email: project.faculty.user.email,
              mobile: project.faculty.mobile,
              role: "FACULTY",
              whatsappConsent: project.faculty.user.whatsappConsent,
              link: `/faculty/projects/${projectId}`,
            }]
          : []),
        ...(project.mentor?.user
          ? [{
              id: project.mentor.userId,
              userId: project.mentor.userId,
              name: project.mentor.user.name,
              email: project.mentor.user.email,
              mobile: project.mentor.mobile,
              role: "MENTOR",
              whatsappConsent: project.mentor.user.whatsappConsent,
              link: `/mentor/projects/${projectId}`,
            }]
          : []),
      ];

      for (const recipient of recipients) {
        await dispatchMultiChannel({
          dedupKey: `project-status-${newStatus}-${projectId}-${dateKey}-${recipient.id}`,
          channels: ["IN_APP", "EMAIL"],
          recipient,
          title,
          body,
          link: recipient.link,
          emailTemplate: "statusChange",
          emailData: { title, message: body },
          metadata: { notificationType: notifType, projectId },
        });
      }
    }

    return progress;
  } catch (err) {
    console.error("Progress calculation error:", err.message);
    return 0;
  }
}

/**
 * Advance the current week of a project
 */
async function advanceProjectWeek(projectId) {
  const project = await prisma.project.findUnique({ where: { id: projectId } });
  if (!project) return;
  await prisma.project.update({
    where: { id: projectId },
    data: { currentWeek: project.currentWeek + 1 },
  });
}

module.exports = { calculateProgress, advanceProjectWeek };
