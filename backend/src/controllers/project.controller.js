const prisma = require("../config/prisma");
const { logActivity } = require("../services/activityLog.service");
const { notifyStudent } = require("../services/notification.service");
const { dispatchMultiChannel } = require("../services/channelNotification.service");
const { recommendMentor, getMentorsForDomain, getAllMentorsWithWorkload } = require("../services/mentorRecommendation.service");
const { calculateProgress } = require("../services/progress.service");
const { scopeProjectWhere, getAccessibleProject } = require("../services/access.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");

const PROJECT_INCLUDE = {
  subject: true,
  academicYear: true,
  // `user: true` / `student: true` would serialize passwordHash (and the
  // student activation token) into every project response — always select.
  faculty: { include: { user: { select: SAFE_USER_SELECT } } },
  mentor: { include: { user: { select: SAFE_USER_SELECT } } },
  domain: true,
  members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
  // Reviews must be nested here — the Overview tab renders the approval
  // history from project.idea.reviews, and without this it always reads
  // "No review recorded yet" even when reviews exist.
  idea: {
    include: {
      domain: true,
      reviews: {
        include: {
          reviewer: { include: { user: { select: { name: true } } } },
          mentorReviewer: { include: { user: { select: { name: true } } } },
        },
        orderBy: { reviewedAt: "desc" },
      },
    },
  },
  milestones: { orderBy: { weekNumber: "asc" } },
  _count: { select: { weeklyProgress: true, documents: true } },
};

async function getProjects(req, res, next) {
  try {
    const { role, id: userId } = req.user;
    const { subjectId, facultyId, mentorId, domainId, status, academicYearId, minProgress, search, page = 1, limit = 20 } = req.query;

    const where = {};
    if (subjectId) where.subjectId = subjectId;
    if (domainId) where.domainId = domainId;
    if (status) where.status = status;
    if (academicYearId) where.academicYearId = academicYearId;
    if (minProgress !== undefined && minProgress !== "") {
      const parsedMin = Number(minProgress);
      if (Number.isFinite(parsedMin) && parsedMin > 0) {
        where.progress = { gte: parsedMin };
      }
    }

    // Role-based filtering: Admin sees all, faculty strictly sees assigned projects
    if (role === "FACULTY") {
      const faculty = await prisma.faculty.findUnique({ where: { userId } });
      if (!faculty) return res.status(403).json({ message: "Faculty profile not found." });

      // Strictly assigned faculty only
      where.facultyId = faculty.id;
    } else if (role === "MENTOR") {
      const mentor = await prisma.mentor.findUnique({ where: { userId } });
      if (!mentor) return res.status(403).json({ message: "Mentor profile not found." });
      where.mentorId = mentor.id;
    } else if (role === "STUDENT") {
      // Students see only their projects
      const student = await prisma.student.findUnique({ where: { id: userId } });
      if (!student) return res.status(403).json({ message: "Student profile not found." });
      where.members = { some: { studentId: student.id } };
    } else {
      // Admin can filter by facultyId
      if (facultyId) where.facultyId = facultyId;
      if (mentorId) where.mentorId = mentorId;
    }

    if (search) {
      const searchCondition = {
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { members: { some: { student: { name: { contains: search, mode: "insensitive" } } } } },
          { members: { some: { student: { enrollmentNumber: { contains: search, mode: "insensitive" } } } } },
        ],
      };
      if (!where.AND) where.AND = [];
      where.AND.push(searchCondition);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [projects, total] = await Promise.all([
      prisma.project.findMany({
        where,
        include: PROJECT_INCLUDE,
        orderBy: { updatedAt: "desc" },
        skip,
        take: parseInt(limit),
      }),
      prisma.project.count({ where }),
    ]);

    res.json({ projects, total, page: parseInt(page), limit: parseInt(limit), totalPages: Math.ceil(total / parseInt(limit)) });
  } catch (err) { next(err); }
}

async function getProjectById(req, res, next) {
  try {
    const { id } = req.params;

    // Scope the lookup to what this caller may see — a valid token for one
    // role must not be able to read another cohort's project by guessing an id.
    const scope = await scopeProjectWhere(req.user);

    const project = await prisma.project.findFirst({
      where: { AND: [{ id }, scope] },
      include: {
        ...PROJECT_INCLUDE,
        weeklyProgress: {
          include: {
            reviews: {
              include: {
                mentor: { include: { user: { select: SAFE_USER_SELECT } } },
                faculty: { include: { user: { select: SAFE_USER_SELECT } } },
              },
            },
          },
          orderBy: { weekNumber: "asc" },
        },
        documents: {
          include: { versions: { orderBy: { version: "desc" }, take: 5 } },
        },
        conversations: {
          include: { participants: true, messages: { take: 1, orderBy: { sentAt: "desc" } } },
        },
        evaluations:
          req.user.role === "STUDENT"
            ? {
                where: { isPublished: true },
                include: {
                  marks: { include: { criteria: true } },
                  studentEvaluations: {
                    where: { studentId: req.user.id },
                    include: { marks: { include: { criteria: true } } },
                  },
                },
                orderBy: { reviewType: "asc" },
              }
            : {
                include: {
                  marks: { include: { criteria: true } },
                  studentEvaluations: {
                    include: {
                      student: { select: STUDENT_SUMMARY_SELECT },
                      marks: { include: { criteria: true } },
                    },
                  },
                },
                orderBy: { reviewType: "asc" },
              },
        presentations: { orderBy: { scheduledAt: "desc" } },
        meetings: { orderBy: { scheduledAt: "desc" }, take: 10 },
      },
    });
    if (!project) return res.status(404).json({ message: "Project not found." });

    // Backwards-compatible `evaluation` alias (already privacy-filtered for students)
    const finalEval =
      project.evaluations?.find((e) => e.reviewType === "FINAL_REVIEW") ||
      project.evaluations?.[0] ||
      null;
    res.json({ ...project, evaluation: finalEval });
  } catch (err) { next(err); }
}

async function createProject(req, res, next) {
  try {
    const { title, subjectId, academicYearId, studentIds } = req.body;
    const { role, id: userId } = req.user;

    if (!title || !subjectId || !academicYearId) {
      return res.status(400).json({ message: "Title, subjectId, and academicYearId are required." });
    }

    // Get faculty from the subject
    const subject = await prisma.subject.findUnique({
      where: { id: subjectId },
      include: { faculty: { include: { faculty: true } } },
    });
    if (!subject) return res.status(404).json({ message: "Subject not found." });

    let facultyId;
    if (role === "FACULTY") {
      const faculty = await prisma.faculty.findUnique({ where: { userId } });
      if (!faculty) return res.status(403).json({ message: "Faculty profile not found." });
      facultyId = faculty.id;
    } else {
      facultyId = subject.faculty[0]?.facultyId;
      if (!facultyId) {
        const fallbackFaculty = await prisma.faculty.findFirst();
        facultyId = fallbackFaculty?.id;
      }
    }

    if (!facultyId) {
      return res.status(400).json({ message: "No faculty found in the system to assign to this project." });
    }

    const project = await prisma.$transaction(async (tx) => {
      const p = await tx.project.create({
        data: { title, subjectId, academicYearId, facultyId, status: "DRAFT" },
      });

      let memberStudentIds = studentIds || [];
      if (role === "STUDENT") {
        const student = await tx.student.findUnique({ where: { id: userId } });
        if (student && !memberStudentIds.includes(student.id)) {
          memberStudentIds = [student.id, ...memberStudentIds];
        }
      }

      if (memberStudentIds.length) {
        await tx.projectMember.createMany({
          data: memberStudentIds.map((sid, i) => ({ projectId: p.id, studentId: sid, isLead: i === 0 })),
          skipDuplicates: true,
        });
      }

      return p;
    });

    await logActivity({ userId: role !== "STUDENT" ? userId : undefined, action: "CREATE_PROJECT", entityType: "Project", entityId: project.id, projectId: project.id });
    res.status(201).json(project);
  } catch (err) { next(err); }
}

async function updateProject(req, res, next) {
  try {
    const { id } = req.params;
    const { title, status, currentWeek, startDate, endDate, domainId, mentorId } = req.body;

    // Write access must be at least as tight as read access. Without this a
    // caller who gets 404 on GET could still PUT the same id successfully.
    const existing = await getAccessibleProject(req.user, id);
    if (!existing) return res.status(404).json({ message: "Project not found." });

    const project = await prisma.project.update({
      where: { id },
      data: {
        ...(title && { title }),
        ...(status && { status }),
        ...(currentWeek !== undefined && { currentWeek: parseInt(currentWeek) }),
        ...(startDate && { startDate: new Date(startDate) }),
        ...(endDate && { endDate: new Date(endDate) }),
        ...(domainId !== undefined && { domainId }),
        ...(mentorId !== undefined && { mentorId }),
      },
    });
    res.json(project);
  } catch (err) { next(err); }
}

// Project idea submission
async function submitProjectIdea(req, res, next) {
  try {
    const { projectId } = req.params;
    const { title, abstract, problemStatement, objectives, scope, technologies, expectedOutcome, teamMembers, domainId } = req.body;

    const project = await prisma.project.findUnique({ where: { id: projectId }, include: { members: true } });
    if (!project) return res.status(404).json({ message: "Project not found." });

    // Only a member of this project may submit or revise its idea — otherwise
    // any student could overwrite another team's submission.
    if (req.user.role === "STUDENT") {
      const isMember = project.members.some((m) => m.studentId === req.user.id);
      if (!isMember) {
        return res.status(403).json({ message: "You are not a member of this project." });
      }

      // Institutional attendance rule check: only enforced if ATTENDANCE_ENABLED is explicitly enabled
      const attendanceSetting = await prisma.systemSetting.findUnique({ where: { key: "ATTENDANCE_ENABLED" } });
      if (attendanceSetting?.value === "true") {
        const minAttendanceRule = await prisma.systemSetting.findUnique({ where: { key: "MIN_ATTENDANCE_FOR_IDEA" } });
        const minRequired = Number(minAttendanceRule?.value || 0);

        if (minRequired > 0) {
          const studentRecords = await prisma.attendanceRecord.findMany({
            where: { studentId: req.user.id, subjectId: project.subjectId },
          });

          if (studentRecords.length > 0) {
            const present = studentRecords.filter((r) => r.isPresent).length;
            const percentage = (present / studentRecords.length) * 100;
            if (percentage < minRequired) {
              return res.status(403).json({
                message: `Institutional policy requires a minimum of ${minRequired}% attendance to submit project ideas. Your current attendance is ${percentage.toFixed(1)}%.`,
              });
            }
          }
        }
      }
    }

    const idea = await prisma.projectIdea.upsert({
      where: { projectId },
      create: { projectId, title, abstract, problemStatement, objectives, scope, technologies, expectedOutcome, teamMembers, domainId, status: "PENDING" },
      update: { title, abstract, problemStatement, objectives, scope, technologies, expectedOutcome, teamMembers, domainId, status: "PENDING" },
    });

    // Auto-link teammates to ProjectMember if enrollment numbers or emails were entered
    if (teamMembers && typeof teamMembers === "string") {
      const tokens = teamMembers
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (tokens.length > 0) {
        const foundStudents = await prisma.student.findMany({
          where: {
            OR: [
              { enrollmentNumber: { in: tokens, mode: "insensitive" } },
              { email: { in: tokens, mode: "insensitive" } },
            ],
          },
          select: { id: true },
        });

        for (const s of foundStudents) {
          await prisma.projectMember.upsert({
            where: {
              projectId_studentId: { projectId, studentId: s.id },
            },
            create: {
              projectId,
              studentId: s.id,
              isLead: false,
            },
            update: {},
          });
        }
      }
    }

    await prisma.project.update({ where: { id: projectId }, data: { status: "IDEA_SUBMITTED", ...(domainId && { domainId }) } });

    // Notify faculty if assigned and setting allows
    const notifySetting = await prisma.systemSetting.findUnique({ where: { key: "NOTIFY_ON_IDEA_SUBMISSION" } });
    if (project.facultyId && notifySetting?.value !== "false") {
      const faculty = await prisma.faculty.findUnique({
        where: { id: project.facultyId },
        include: { user: true },
      });
      if (faculty?.user?.id) {
        await dispatchMultiChannel({
          dedupKey: `idea-submitted-${idea.id}-${Date.now()}-${faculty.user.id}`,
          channels: ["IN_APP", "EMAIL"],
          recipient: {
            id: faculty.user.id,
            userId: faculty.user.id,
            name: faculty.user.name,
            email: faculty.user.email,
            mobile: faculty.mobile,
            role: "FACULTY",
            whatsappConsent: faculty.user.whatsappConsent,
          },
          title: "New Project Idea Submitted",
          body: `A new project idea "${title}" has been submitted for your review.`,
          link: `/faculty/projects/${projectId}/idea`,
          emailTemplate: "ideaEvent",
          emailData: { projectTitle: title, statusLabel: "Submitted for Review" },
          metadata: { notificationType: "IDEA_SUBMITTED", projectId, eventId: idea.id },
        });
      }
    }

    res.status(201).json(idea);
  } catch (err) { next(err); }
}

// Faculty reviews project idea
async function reviewProjectIdea(req, res, next) {
  try {
    const { projectId } = req.params;
    const { status, comments } = req.body;
    const { id: userId, role } = req.user;

    if (!status || !["APPROVED", "REJECTED", "CHANGES_REQUIRED"].includes(status)) {
      return res.status(400).json({ message: "Valid status (APPROVED, REJECTED, CHANGES_REQUIRED) is required." });
    }

    const project = await getAccessibleProject(req.user, projectId, {
      idea: true,
      members: { include: { student: true } },
    });
    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });
    if (!project.idea) return res.status(404).json({ message: "Project idea not found." });

    const faculty = await prisma.faculty.findUnique({ where: { userId } });
    let reviewerId = faculty?.id;
    if (!reviewerId && role === "ADMIN") {
      reviewerId = project.facultyId || null;
    }

    if (!reviewerId && role !== "ADMIN") {
      return res.status(403).json({ message: "Faculty profile not found." });
    }

    const createdReview = await prisma.$transaction(async (tx) => {
      const review = await tx.ideaReview.create({
        data: { ideaId: project.idea.id, reviewerId: reviewerId || null, status, comments: comments || null },
      });
      await tx.projectIdea.update({ where: { projectId }, data: { status } });

      let newProjectStatus;
      if (status === "APPROVED") newProjectStatus = "APPROVED";
      else if (status === "REJECTED") newProjectStatus = "REJECTED";
      else newProjectStatus = "CHANGES_REQUIRED";
      await tx.project.update({ where: { id: projectId }, data: { status: newProjectStatus } });
      return review;
    });

    const notifType =
      status === "APPROVED"
        ? "IDEA_APPROVED"
        : status === "REJECTED"
          ? "IDEA_REJECTED"
          : "IDEA_CHANGES_REQUIRED";
    const statusLabel =
      status === "APPROVED" ? "Approved" : status === "REJECTED" ? "Rejected" : "Changes Required";

    for (const m of project.members) {
      await dispatchMultiChannel({
        dedupKey: `idea-reviewed-${createdReview.id}-${m.studentId}`,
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
        title: `Project Idea ${statusLabel}`,
        body: comments || `Your project idea for "${project.title}" has been ${statusLabel.toLowerCase()}.`,
        link: `/student/projects/${projectId}`,
        emailTemplate: "ideaEvent",
        emailData: { projectTitle: project.title, statusLabel, comments },
        metadata: { notificationType: notifType, projectId, eventId: createdReview.id },
      });
    }

    res.json({ message: "Review submitted." });
  } catch (err) { next(err); }
}

// Mentor recommendation
async function getMentorRecommendation(req, res, next) {
  try {
    const { projectId } = req.params;
    const project = await getAccessibleProject(req.user, projectId, { domain: true });
    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });

    const { recommended, allMentors, domainMatchesCount } = await getAllMentorsWithWorkload(project.domainId);

    res.json({
      recommended,
      recommendation: recommended,
      candidates: allMentors,
      mentors: allMentors,
      allMentors,
      domainMatchesCount,
      projectDomain: project.domain,
    });
  } catch (err) { next(err); }
}

// Assign mentor to project
async function assignMentor(req, res, next) {
  try {
    const { projectId } = req.params;
    const { mentorId } = req.body;
    const { id: userId } = req.user;

    const project = await getAccessibleProject(req.user, projectId, {
      members: { include: { student: true } },
    });
    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });

    await prisma.project.update({
      where: { id: projectId },
      data: { mentorId, status: "MENTOR_ASSIGNED" },
    });

    const mentor = await prisma.mentor.findUnique({ where: { id: mentorId }, include: { user: true } });
    const mentorName = mentor?.user?.name || "Assigned Mentor";

    for (const m of project.members) {
      await dispatchMultiChannel({
        dedupKey: `mentor-assigned-${projectId}-${mentorId}-${m.studentId}`,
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
        title: "Mentor Assigned",
        body: `${mentorName} has been assigned as your mentor for "${project.title}".`,
        link: `/student/projects/${projectId}`,
        emailTemplate: "mentorAssigned",
        emailData: { projectTitle: project.title, mentorName },
        metadata: { notificationType: "MENTOR_ASSIGNED", projectId, eventId: mentorId },
      });
    }

    if (mentor?.user) {
      await dispatchMultiChannel({
        dedupKey: `mentor-assigned-${projectId}-${mentorId}-${mentor.userId}`,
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
        title: "New Project Assigned for Mentorship",
        body: `You have been assigned as mentor for project "${project.title}".`,
        link: `/mentor/projects/${projectId}`,
        emailTemplate: "mentorAssigned",
        emailData: { projectTitle: project.title, mentorName },
        metadata: { notificationType: "MENTOR_ASSIGNED", projectId, eventId: mentorId },
      });
    }

    await logActivity({ userId, action: "ASSIGN_MENTOR", entityType: "Project", entityId: projectId, projectId });
    res.json({ message: "Mentor assigned successfully." });
  } catch (err) { next(err); }
}

async function deleteProject(req, res, next) {
  try {
    const { id } = req.params;
    const { role } = req.user || {};

    if (role !== "ADMIN" && role !== "FACULTY") {
      return res.status(403).json({ message: "You are not authorized to delete projects." });
    }

    const project = await prisma.project.findUnique({ where: { id } });
    if (!project) {
      return res.status(404).json({ message: "Project not found." });
    }

    if (role === "FACULTY") {
      const accessible = await getAccessibleProject(req.user, id);
      if (!accessible) {
        return res.status(403).json({ message: "You are not authorized to delete this project." });
      }
    }

    await prisma.project.delete({ where: { id } });

    await logActivity({
      userId: req.user.id,
      action: "DELETE_PROJECT",
      entityType: "Project",
      entityId: id,
    });

    res.json({ message: "Project deleted." });
  } catch (err) { next(err); }
}

// Student projects (for student dashboard)
async function getStudentProjects(req, res, next) {
  try {
    const { id: studentId } = req.user;
    const student = await prisma.student.findUnique({ where: { id: studentId } });
    if (!student) return res.status(404).json({ message: "Student not found." });

    const projects = await prisma.project.findMany({
      where: { members: { some: { studentId: student.id } } },
      include: {
        subject: true,
        faculty: { include: { user: { select: SAFE_USER_SELECT } } },
        mentor: { include: { user: { select: SAFE_USER_SELECT } } },
        domain: true,
        members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
        milestones: { orderBy: { weekNumber: "asc" }, take: 20 },
        idea: true,
        _count: { select: { weeklyProgress: true, documents: true } },
      },
      orderBy: { updatedAt: "desc" },
    });

    res.json(projects);
  } catch (err) { next(err); }
}

const { generateProjectReportPdf } = require("../services/projectReportPdf.service");

async function downloadProjectReportPdf(req, res, next) {
  try {
    const { id: projectId } = req.params;
    const scope = await scopeProjectWhere(req.user);
    const project = await prisma.project.findFirst({
      where: { AND: [{ id: projectId }, scope] },
      include: {
        subject: true,
        academicYear: true,
        domain: true,
        faculty: { include: { user: { select: SAFE_USER_SELECT } } },
        mentor: { include: { user: { select: SAFE_USER_SELECT } } },
        members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
        milestones: true,
        weeklyProgress: true,
        documents: true,
      },
    });

    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });

    const isStudent = req.user.role === "STUDENT";
    const evaluations = await prisma.evaluation.findMany({
      where: {
        projectId,
        ...(isStudent && { isPublished: true }),
      },
      include: {
        marks: { include: { criteria: true } },
        studentEvaluations: isStudent
          ? { where: { studentId: req.user.id }, include: { student: { select: STUDENT_SUMMARY_SELECT } } }
          : { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
      },
      orderBy: { reviewType: "asc" },
    });

    const pdfBuffer = await generateProjectReportPdf(project, evaluations);

    const safeTitle = (project.title || "project")
      .replace(/[^a-zA-Z0-9-_]/g, "_")
      .slice(0, 30);
    const filename = `SAPMS-Report-${safeTitle}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(pdfBuffer);
  } catch (err) { next(err); }
}

async function addProjectMember(req, res, next) {
  try {
    const { id: projectId } = req.params;
    const { studentId, enrollmentNumber } = req.body;

    const project = await getAccessibleProject(req.user, projectId, {
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
    });
    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });

    const isStaff = req.user.role === "ADMIN" || req.user.role === "FACULTY";
    const isLead = req.user.role === "STUDENT" && project.members.some((m) => m.studentId === req.user.id && m.isLead);
    if (!isStaff && !isLead) {
      return res.status(403).json({ message: "Only faculty, admin, or the team lead can add teammates." });
    }

    let targetStudent = null;
    if (studentId) {
      targetStudent = await prisma.student.findUnique({ where: { id: studentId }, select: STUDENT_SUMMARY_SELECT });
    } else if (enrollmentNumber) {
      const term = String(enrollmentNumber).trim();
      targetStudent = await prisma.student.findFirst({
        where: {
          OR: [
            { enrollmentNumber: { equals: term, mode: "insensitive" } },
            { email: { equals: term, mode: "insensitive" } },
          ],
        },
        select: STUDENT_SUMMARY_SELECT,
      });
    }

    if (!targetStudent) {
      return res.status(404).json({ message: "Student not found with that enrollment number or email." });
    }

    const member = await prisma.projectMember.upsert({
      where: {
        projectId_studentId: { projectId, studentId: targetStudent.id },
      },
      create: {
        projectId,
        studentId: targetStudent.id,
        isLead: false,
      },
      update: {},
      include: { student: { select: STUDENT_SUMMARY_SELECT } },
    });

    // Notify the invited student
    await notifyStudent({
      studentId: targetStudent.id,
      type: "GENERAL",
      title: "Team Project Invitation",
      body: `You have been added to the team for project "${project.title}".`,
      link: `/student/projects/${projectId}`,
    });

    res.status(201).json({ message: "Teammate added successfully.", member });
  } catch (err) { next(err); }
}

async function removeProjectMember(req, res, next) {
  try {
    const { id: projectId, memberId } = req.params;

    const project = await getAccessibleProject(req.user, projectId, { members: true });
    if (!project) return res.status(404).json({ message: "Project not found or not accessible." });

    const isStaff = req.user.role === "ADMIN" || req.user.role === "FACULTY";
    const isLead = req.user.role === "STUDENT" && project.members.some((m) => m.studentId === req.user.id && m.isLead);
    if (!isStaff && !isLead) {
      return res.status(403).json({ message: "Only faculty, admin, or the team lead can remove teammates." });
    }

    const member = await prisma.projectMember.findFirst({
      where: {
        projectId,
        OR: [{ id: memberId }, { studentId: memberId }],
      },
    });

    if (!member) return res.status(404).json({ message: "Member not found in this project." });
    if (member.isLead) {
      return res.status(400).json({ message: "Cannot remove the team lead. Reassign lead first." });
    }

    await prisma.projectMember.delete({ where: { id: member.id } });
    res.json({ message: "Member removed from project team." });
  } catch (err) { next(err); }
}

module.exports = {
  getProjects, getProjectById, createProject, updateProject, deleteProject,
  submitProjectIdea, reviewProjectIdea,
  getMentorRecommendation, assignMentor,
  getStudentProjects,
  downloadProjectReportPdf,
  addProjectMember,
  removeProjectMember,
};
