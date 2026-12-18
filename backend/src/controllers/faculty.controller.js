const bcrypt = require("bcryptjs");
const prisma = require("../config/prisma");
const { logActivity } = require("../services/activityLog.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");

async function getFaculty(req, res, next) {
  try {
    const faculty = await prisma.faculty.findMany({
      include: {
        user: { select: { id: true, name: true, email: true, role: true, isActive: true, profilePhoto: true, createdAt: true } },
        subjects: { include: { subject: true } },
        _count: { select: { projects: true } },
      },
      orderBy: { user: { name: "asc" } },
    });
    res.json(faculty);
  } catch (err) { next(err); }
}

async function getFacultyById(req, res, next) {
  try {
    const faculty = await prisma.faculty.findUnique({
      where: { id: req.params.id },
      include: {
        user: { select: SAFE_USER_SELECT },
        subjects: { include: { subject: { include: { semester: true, academicYear: true } } } },
        projects: {
          include: {
            subject: true,
            members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
          },
          take: 10,
          orderBy: { createdAt: "desc" },
        },
      },
    });
    if (!faculty) return res.status(404).json({ message: "Faculty not found." });
    res.json(faculty);
  } catch (err) { next(err); }
}

async function createFaculty(req, res, next) {
  try {
    const { name, email, facultyId, designation, mobile, password, subjectIds } = req.body;
    if (!name || !email || !facultyId || !designation || !password) {
      return res.status(400).json({ message: "Name, email, facultyId, designation, and password are required." });
    }

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ message: "Email already in use." });

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { name, email, passwordHash, role: "FACULTY" },
      });
      const faculty = await tx.faculty.create({
        data: { userId: user.id, facultyId, designation, mobile },
      });
      if (subjectIds?.length) {
        await tx.facultySubject.createMany({
          data: subjectIds.map((sid) => ({ facultyId: faculty.id, subjectId: sid })),
          skipDuplicates: true,
        });
      }
      return faculty;
    });

    await logActivity({ userId: req.user.id, action: "CREATE_FACULTY", entityType: "Faculty", entityId: result.id });
    res.status(201).json(result);
  } catch (err) { next(err); }
}

async function updateFaculty(req, res, next) {
  try {
    const { id } = req.params;
    const { name, email, designation, mobile, isActive, subjectIds } = req.body;

    const faculty = await prisma.faculty.findUnique({ where: { id }, include: { user: { select: SAFE_USER_SELECT } } });
    if (!faculty) return res.status(404).json({ message: "Faculty not found." });

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: faculty.userId },
        data: { ...(name && { name }), ...(email && { email }), ...(isActive !== undefined && { isActive }) },
      });
      await tx.faculty.update({
        where: { id },
        data: { ...(designation && { designation }), ...(mobile !== undefined && { mobile }) },
      });
      if (subjectIds !== undefined) {
        await tx.facultySubject.deleteMany({ where: { facultyId: id } });
        if (subjectIds.length) {
          await tx.facultySubject.createMany({
            data: subjectIds.map((sid) => ({ facultyId: id, subjectId: sid })),
            skipDuplicates: true,
          });
        }
      }
    });

    const updated = await prisma.faculty.findUnique({
      where: { id },
      include: { user: { select: SAFE_USER_SELECT }, subjects: { include: { subject: true } } },
    });
    res.json(updated);
  } catch (err) { next(err); }
}

async function deleteFaculty(req, res, next) {
  try {
    const { id } = req.params;
    const { reassignTo } = req.body || {};

    const faculty = await prisma.faculty.findUnique({
      where: { id },
      include: {
        projects: true,
        user: { include: { mentor: true } },
      },
    });
    if (!faculty) return res.status(404).json({ message: "Faculty not found." });

    await prisma.$transaction(async (tx) => {
      // Find a fallback faculty if projects need to be reassigned
      let targetFacultyId = reassignTo;
      if (!targetFacultyId) {
        const otherFaculty = await tx.faculty.findFirst({
          where: { id: { not: id } },
        });
        targetFacultyId = otherFaculty?.id;
      }

      if (targetFacultyId) {
        // Reassign projects to another active faculty member
        await tx.project.updateMany({
          where: { facultyId: id },
          data: { facultyId: targetFacultyId },
        });
      } else {
        // If no other faculty exists in system, delete projects
        await tx.project.deleteMany({
          where: { facultyId: id },
        });
      }

      // Nullify optional reviewer and evaluation foreign keys on Faculty
      await tx.ideaReview.updateMany({ where: { reviewerId: id }, data: { reviewerId: null } });
      await tx.documentVersion.updateMany({ where: { facultyId: id }, data: { facultyId: null } });
      await tx.progressReview.updateMany({ where: { facultyId: id }, data: { facultyId: null } });
      await tx.meeting.updateMany({ where: { facultyId: id }, data: { facultyId: null } });
      await tx.presentation.updateMany({ where: { facultyId: id }, data: { facultyId: null } });
      await tx.evaluation.updateMany({ where: { facultyId: id }, data: { facultyId: null } });
      await tx.milestone.updateMany({ where: { facultyId: id }, data: { facultyId: null } });

      // Handle any linked mentor profile if present
      if (faculty.user?.mentor?.id) {
        const mentorId = faculty.user.mentor.id;
        await tx.project.updateMany({ where: { mentorId }, data: { mentorId: null } });
        await tx.progressReview.updateMany({ where: { mentorId }, data: { mentorId: null } });
        await tx.documentVersion.updateMany({ where: { mentorId }, data: { mentorId: null } });
        await tx.ideaReview.updateMany({ where: { mentorReviewerId: mentorId }, data: { mentorReviewerId: null } });
        await tx.meeting.updateMany({ where: { mentorId }, data: { mentorId: null } });
        await tx.mentorDomain.deleteMany({ where: { mentorId } });
        await tx.mentor.deleteMany({ where: { id: mentorId } });
      }

      // Clean up User dependencies (ActivityLog, ConversationParticipant, Message)
      await tx.activityLog.updateMany({ where: { userId: faculty.userId }, data: { userId: null } });
      await tx.conversationParticipant.deleteMany({ where: { userId: faculty.userId } });
      await tx.message.deleteMany({ where: { senderId: faculty.userId } });

      // Delete user (which cascades to Faculty and FacultySubject)
      await tx.user.delete({ where: { id: faculty.userId } });
    });

    res.json({ message: "Faculty deleted successfully." });
  } catch (err) { next(err); }
}

async function resetFacultyPassword(req, res, next) {
  try {
    const { id } = req.params;
    const { password } = req.body;
    if (!password || password.length < 6) return res.status(400).json({ message: "Password must be at least 6 characters." });
    const faculty = await prisma.faculty.findUnique({ where: { id } });
    if (!faculty) return res.status(404).json({ message: "Faculty not found." });
    const hash = await bcrypt.hash(password, 12);
    await prisma.user.update({ where: { id: faculty.userId }, data: { passwordHash: hash } });
    res.json({ message: "Password reset successfully." });
  } catch (err) { next(err); }
}

/**
 * Promote a faculty member to also be a Mentor.
 * Creates a Mentor record linked to the same User and switches the User.role
 * from FACULTY → MENTOR so they can log in with mentor privileges.
 */
async function promoteToMentor(req, res, next) {
  try {
    const { id } = req.params;
    const { mentorId, expertise } = req.body;

    if (!mentorId) {
      return res.status(400).json({ message: "mentorId is required." });
    }

    const faculty = await prisma.faculty.findUnique({
      where: { id },
      include: { user: true },
    });
    if (!faculty) return res.status(404).json({ message: "Faculty not found." });

    // Check if this user already has a Mentor record
    const existingMentor = await prisma.mentor.findUnique({
      where: { userId: faculty.userId },
    });
    if (existingMentor) {
      return res.status(409).json({ message: "This faculty member is already registered as a mentor." });
    }

    // Check mentorId uniqueness
    const mentorIdTaken = await prisma.mentor.findUnique({ where: { mentorId } });
    if (mentorIdTaken) {
      return res.status(409).json({ message: `Mentor ID "${mentorId}" is already in use.` });
    }

    const mentor = await prisma.$transaction(async (tx) => {
      // Create the Mentor profile
      const created = await tx.mentor.create({
        data: {
          userId: faculty.userId,
          mentorId,
          mobile: faculty.mobile,
          expertise: expertise || null,
        },
      });
      // Switch the user's role to MENTOR
      await tx.user.update({
        where: { id: faculty.userId },
        data: { role: "MENTOR" },
      });
      return created;
    });

    await logActivity({
      userId: req.user.id,
      action: "PROMOTE_FACULTY_TO_MENTOR",
      entityType: "Mentor",
      entityId: mentor.id,
    });

    res.status(201).json({
      message: `${faculty.user.name} has been promoted to mentor successfully.`,
      mentor,
    });
  } catch (err) { next(err); }
}

module.exports = { getFaculty, getFacultyById, createFaculty, updateFaculty, deleteFaculty, resetFacultyPassword, promoteToMentor };
