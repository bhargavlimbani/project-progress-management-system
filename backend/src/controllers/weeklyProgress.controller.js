const prisma = require("../config/prisma");
const { calculateProgress } = require("../services/progress.service");
const { dispatchMultiChannel } = require("../services/channelNotification.service");
const { logActivity } = require("../services/activityLog.service");
const { getAccessibleProject } = require("../services/access.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");

const STAFF_NOTIFY_USER_SELECT = { ...SAFE_USER_SELECT, whatsappConsent: true };

async function getWeeklyProgress(req, res, next) {
  try {
    const { projectId } = req.params;
    const accessible = await getAccessibleProject(req.user, projectId);
    if (!accessible) {
      return res.status(404).json({ message: "Project not found or not accessible." });
    }

    const progress = await prisma.weeklyProgress.findMany({
      where: { projectId },
      include: {
        milestone: true,
        reviews: {
          include: {
            mentor: { include: { user: { select: SAFE_USER_SELECT } } },
            faculty: { include: { user: { select: SAFE_USER_SELECT } } },
          },
        },
        student: { select: STUDENT_SUMMARY_SELECT },
      },
      orderBy: { weekNumber: "asc" },
    });
    res.json(progress);
  } catch (err) { next(err); }
}

async function submitWeeklyProgress(req, res, next) {
  try {
    const { projectId } = req.params;
    const {
      weekNumber, taskTitle, description, completedWork,
      problemsFaced, nextWeekPlan, githubUrl, demoUrl,
      screenshots = [], files = [], milestoneId,
    } = req.body;

    const { id: studentId, role } = req.user;
    if (role !== "STUDENT") {
      return res.status(403).json({ message: "Only project students can submit weekly progress." });
    }

    if (!weekNumber || !taskTitle || !description || !completedWork) {
      return res.status(400).json({ message: "Week number, task title, description, and completed work are required." });
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        members: { select: { studentId: true } },
        mentor: { include: { user: { select: STAFF_NOTIFY_USER_SELECT } } },
        faculty: { include: { user: { select: STAFF_NOTIFY_USER_SELECT } } },
      },
    });
    if (!project) return res.status(404).json({ message: "Project not found." });
    if (!project.members.some((m) => m.studentId === studentId)) {
      return res.status(403).json({ message: "You can submit weekly progress only for your own project." });
    }

    const student = await prisma.student.findUnique({
      where: { id: studentId },
      select: STUDENT_SUMMARY_SELECT,
    });
    if (!student) return res.status(404).json({ message: "Student profile not found." });

    const existing = await prisma.weeklyProgress.findUnique({
      where: { projectId_weekNumber: { projectId, weekNumber: parseInt(weekNumber) } },
    });

    let progress;
    if (existing) {
      progress = await prisma.weeklyProgress.update({
        where: { id: existing.id },
        data: {
          taskTitle, description, completedWork, problemsFaced, nextWeekPlan,
          githubUrl, demoUrl, screenshots, files, milestoneId,
        },
      });
    } else {
      progress = await prisma.weeklyProgress.create({
        data: {
          projectId, studentId: student.id,
          weekNumber: parseInt(weekNumber),
          taskTitle, description, completedWork, problemsFaced, nextWeekPlan,
          githubUrl, demoUrl, screenshots, files, milestoneId,
        },
      });
    }

    if (project.currentWeek < parseInt(weekNumber)) {
      await prisma.project.update({
        where: { id: projectId },
        data: { currentWeek: parseInt(weekNumber), status: "IN_PROGRESS" },
      });
    }

    const submitEventTs = Date.now();
    // Notify assigned mentor (or faculty if no mentor assigned)
    if (project?.mentor?.user) {
      await dispatchMultiChannel({
        dedupKey: `progress-submitted-${progress.id}-${submitEventTs}-${project.mentor.userId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: project.mentor.userId,
          userId: project.mentor.userId,
          name: project.mentor.user.name,
          email: project.mentor.user.email,
          mobile: project.mentor.mobile,
          role: "MENTOR",
          whatsappConsent: project.mentor.user.whatsappConsent,
        },
        title: "Weekly Progress Submitted",
        body: `Week ${weekNumber} progress for "${project.title}" requires your review.`,
        link: "/mentor/weekly-reviews",
        emailTemplate: "progressEvent",
        emailData: {
          projectTitle: project.title,
          weekNumber,
          statusLabel: "Submitted",
          reviewerRole: "Student Update",
        },
        metadata: {
          notificationType: "WEEKLY_PROGRESS_SUBMITTED",
          projectId,
          eventId: progress.id,
        },
      });
    } else if (project?.faculty?.user) {
      await dispatchMultiChannel({
        dedupKey: `progress-submitted-${progress.id}-${submitEventTs}-${project.faculty.userId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: project.faculty.userId,
          userId: project.faculty.userId,
          name: project.faculty.user.name,
          email: project.faculty.user.email,
          mobile: project.faculty.mobile,
          role: "FACULTY",
          whatsappConsent: project.faculty.user.whatsappConsent,
        },
        title: "Weekly Progress Submitted",
        body: `Week ${weekNumber} progress for "${project.title}" has been submitted.`,
        link: `/faculty/projects/${projectId}?tab=progress`,
        emailTemplate: "progressEvent",
        emailData: {
          projectTitle: project.title,
          weekNumber,
          statusLabel: "Submitted",
          reviewerRole: "Student Update",
        },
        metadata: {
          notificationType: "WEEKLY_PROGRESS_SUBMITTED",
          projectId,
          eventId: progress.id,
        },
      });
    }

    await logActivity({ studentId: student.id, action: "SUBMIT_WEEKLY_PROGRESS", entityType: "WeeklyProgress", entityId: progress.id, projectId });
    res.status(201).json(progress);
  } catch (err) { next(err); }
}

async function reviewProgress(req, res, next) {
  try {
    const { progressId } = req.params;
    const { status, feedback } = req.body;
    const { id: userId, role } = req.user;

    const wp = await prisma.weeklyProgress.findUnique({
      where: { id: progressId },
      include: {
        project: {
          include: {
            members: { include: { student: true } },
            faculty: { include: { user: true } },
          },
        },
      },
    });
    if (!wp) return res.status(404).json({ message: "Weekly progress not found." });

    const accessible = await getAccessibleProject(req.user, wp.projectId);
    if (!accessible) {
      return res.status(403).json({ message: "You are not authorized to review progress for this project." });
    }

    let data = { progressId, status, feedback };

    if (role === "MENTOR") {
      const mentor = await prisma.mentor.findUnique({ where: { userId } });
      if (!mentor) return res.status(403).json({ message: "Mentor profile not found." });
      data.mentorId = mentor.id;
    } else if (role === "FACULTY" || role === "ADMIN") {
      const faculty = await prisma.faculty.findUnique({ where: { userId } });
      if (!faculty && role !== "ADMIN") return res.status(403).json({ message: "Faculty profile not found." });
      data.facultyId = faculty?.id || wp.project.facultyId || null;
    } else {
      return res.status(403).json({ message: "Only mentors, faculty, and administrators can review progress." });
    }

    const review = await prisma.progressReview.create({ data });

    const notifType = status === "APPROVED" ? "WEEKLY_PROGRESS_APPROVED" : "WEEKLY_PROGRESS_REJECTED";
    const statusLabel = status.replace(/_/g, " ");
    const reviewerLabel = role === "MENTOR" ? "Mentor" : "Faculty";

    for (const m of wp.project.members) {
      await dispatchMultiChannel({
        dedupKey: `progress-review-${review.id}-${m.studentId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: m.student.id,
          studentId: m.student.id,
          name: m.student.name,
          email: m.student.email,
          mobile: m.student.mobile,
          whatsappConsent: m.student.whatsappConsent,
          isStudent: true,
        },
        title: `Week ${wp.weekNumber} ${reviewerLabel} Review: ${statusLabel}`,
        body: feedback || `Your Week ${wp.weekNumber} submission has been ${statusLabel.toLowerCase()}.`,
        link: `/student/projects/${wp.projectId}?tab=progress`,
        emailTemplate: "progressEvent",
        emailData: {
          projectTitle: wp.project.title,
          weekNumber: wp.weekNumber,
          statusLabel,
          reviewerRole: `${reviewerLabel} Review`,
        },
        metadata: {
          notificationType: notifType,
          projectId: wp.projectId,
          eventId: review.id,
        },
      });
    }

    if (role === "FACULTY" && status === "APPROVED") {
      await calculateProgress(wp.projectId);
    }

    // If mentor approved, notify faculty for verification
    if (role === "MENTOR" && status === "APPROVED" && wp.project.faculty?.user) {
      await dispatchMultiChannel({
        dedupKey: `progress-awaiting-faculty-${review.id}-${wp.project.faculty.userId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: wp.project.faculty.userId,
          userId: wp.project.faculty.userId,
          name: wp.project.faculty.user.name,
          email: wp.project.faculty.user.email,
          mobile: wp.project.faculty.mobile,
          role: "FACULTY",
          whatsappConsent: wp.project.faculty.user.whatsappConsent,
        },
        title: "Weekly Progress Ready for Verification",
        body: `Week ${wp.weekNumber} for "${wp.project.title}" has been approved by the mentor and awaits your verification.`,
        link: `/faculty/projects/${wp.projectId}?tab=progress`,
        emailTemplate: "progressEvent",
        emailData: {
          projectTitle: wp.project.title,
          weekNumber: wp.weekNumber,
          statusLabel: "Awaiting Faculty Verification",
          reviewerRole: "Mentor Approved",
        },
        metadata: {
          notificationType: "GENERAL",
          projectId: wp.projectId,
          eventId: review.id,
        },
      });
    }

    res.json({ message: "Review submitted." });
  } catch (err) { next(err); }
}

async function getPendingReviews(req, res, next) {
  try {
    const { id: userId, role } = req.user;
    let where = {};

    if (role === "MENTOR") {
      const mentor = await prisma.mentor.findUnique({ where: { userId } });
      if (!mentor) return res.status(403).json({ message: "Mentor profile not found." });
      where = {
        project: { mentorId: mentor.id },
        reviews: { none: { mentorId: mentor.id } },
      };
    } else if (role === "FACULTY") {
      const faculty = await prisma.faculty.findUnique({ where: { userId } });
      if (!faculty) return res.status(403).json({ message: "Faculty profile not found." });
      where = {
        project: { facultyId: faculty.id },
        reviews: {
          some: { mentorId: { not: null }, status: "APPROVED" },
          none: { facultyId: faculty.id },
        },
      };
    }

    const pending = await prisma.weeklyProgress.findMany({
      where,
      include: {
        project: { include: { subject: true, members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } } } },
        milestone: true,
        reviews: { include: { mentor: { include: { user: { select: SAFE_USER_SELECT } } } } },
        student: { select: STUDENT_SUMMARY_SELECT },
      },
      orderBy: { submittedAt: "asc" },
    });

    res.json(pending);
  } catch (err) { next(err); }
}

const { fetchGitHubStats } = require("../services/github.service");

async function getProjectGitHubStats(req, res, next) {
  try {
    const { projectId } = req.params;
    const accessible = await getAccessibleProject(req.user, projectId);
    if (!accessible) {
      return res.status(404).json({ message: "Project not found or not accessible." });
    }
    const requestedUrl = req.query.url;

    let repoUrl = requestedUrl;
    if (!repoUrl) {
      const latestWp = await prisma.weeklyProgress.findFirst({
        where: { projectId, githubUrl: { not: null } },
        orderBy: { weekNumber: "desc" },
        select: { githubUrl: true },
      });
      repoUrl = latestWp?.githubUrl;
    }

    if (!repoUrl) {
      return res.json({ hasRepo: false, message: "No GitHub repository linked to this project yet." });
    }

    const stats = await fetchGitHubStats(repoUrl);
    res.json({ hasRepo: true, repoUrl, stats });
  } catch (err) { next(err); }
}

module.exports = {
  getWeeklyProgress,
  submitWeeklyProgress,
  reviewProgress,
  getPendingReviews,
  getProjectGitHubStats,
};
