const prisma = require("../config/prisma");
const { dispatchMultiChannel } = require("../services/channelNotification.service");
const { logActivity } = require("../services/activityLog.service");
const { uploadFile } = require("../services/storage.service");
const { getAccessibleProject } = require("../services/access.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");

async function getDocuments(req, res, next) {
  try {
    const { projectId } = req.params;
    const accessible = await getAccessibleProject(req.user, projectId);
    if (!accessible) return res.status(404).json({ message: "Project not found or not accessible." });

    const docs = await prisma.document.findMany({
      where: { projectId },
      include: {
        student: { select: STUDENT_SUMMARY_SELECT },
        versions: {
          orderBy: { version: "desc" },
          include: {
            faculty: { include: { user: { select: SAFE_USER_SELECT } } },
            mentor: { include: { user: { select: SAFE_USER_SELECT } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(docs);
  } catch (err) { next(err); }
}

async function uploadDocument(req, res, next) {
  try {
    const { projectId } = req.params;
    const { type } = req.body;
    const { id: studentId } = req.user;
    const file = req.file;

    if (!type) return res.status(400).json({ message: "Document type is required." });
    if (!file) return res.status(400).json({ message: "File is required." });

    const accessible = await getAccessibleProject(req.user, projectId, {
      faculty: { include: { user: true } },
      mentor: { include: { user: true } },
    });
    if (!accessible) return res.status(404).json({ message: "Project not found or not accessible." });

    const student = await prisma.student.findUnique({ where: { id: studentId } });
    if (!student) return res.status(404).json({ message: "Student not found." });

    const existingDoc = await prisma.document.findFirst({
      where: { projectId, type },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } },
    });

    const stored = await uploadFile(file, "documents");
    const nextVersion = existingDoc ? (existingDoc.versions[0]?.version || 0) + 1 : 1;

    const createdVersion = await prisma.$transaction(async (tx) => {
      let doc = existingDoc;
      if (!doc) {
        doc = await tx.document.create({ data: { projectId, studentId: student.id, type } });
      }
      return tx.documentVersion.create({
        data: {
          documentId: doc.id,
          version: nextVersion,
          fileUrl: stored.fileUrl,
          fileName: stored.fileName,
          fileSize: stored.fileSize,
          mimeType: stored.mimeType,
          status: "PENDING",
        },
      });
    });

    if (accessible.faculty?.user) {
      await dispatchMultiChannel({
        dedupKey: `doc-uploaded-${createdVersion.id}-${accessible.faculty.userId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: accessible.faculty.userId,
          userId: accessible.faculty.userId,
          name: accessible.faculty.user.name,
          email: accessible.faculty.user.email,
          mobile: accessible.faculty.mobile,
          role: "FACULTY",
          whatsappConsent: accessible.faculty.user.whatsappConsent,
        },
        title: "Document Uploaded",
        body: `New ${type} document (v${nextVersion}) uploaded for review in "${accessible.title}".`,
        link: `/faculty/projects/${projectId}?tab=documents`,
        emailTemplate: "documentEvent",
        emailData: {
          projectTitle: accessible.title,
          docType: type,
          version: nextVersion,
          statusLabel: "Uploaded for Review",
        },
        metadata: {
          notificationType: "DOCUMENT_UPLOADED",
          projectId,
          eventId: createdVersion.id,
        },
      });
    }

    if (accessible.mentor?.user) {
      await dispatchMultiChannel({
        dedupKey: `doc-uploaded-${createdVersion.id}-${accessible.mentor.userId}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: {
          id: accessible.mentor.userId,
          userId: accessible.mentor.userId,
          name: accessible.mentor.user.name,
          email: accessible.mentor.user.email,
          mobile: accessible.mentor.mobile,
          role: "MENTOR",
          whatsappConsent: accessible.mentor.user.whatsappConsent,
        },
        title: "Document Uploaded",
        body: `New ${type} document (v${nextVersion}) uploaded for review in "${accessible.title}".`,
        link: `/mentor/projects/${projectId}?tab=documents`,
        emailTemplate: "documentEvent",
        emailData: {
          projectTitle: accessible.title,
          docType: type,
          version: nextVersion,
          statusLabel: "Uploaded for Review",
        },
        metadata: {
          notificationType: "DOCUMENT_UPLOADED",
          projectId,
          eventId: createdVersion.id,
        },
      });
    }

    await logActivity({ studentId: student.id, action: "UPLOAD_DOCUMENT", entityType: "Document", entityId: projectId, projectId });
    res.status(201).json({ message: "Document uploaded successfully.", version: nextVersion });
  } catch (err) { next(err); }
}

async function reviewDocumentVersion(req, res, next) {
  try {
    const { versionId } = req.params;
    const { status, comments } = req.body;
    const { id: userId, role } = req.user;

    const version = await prisma.documentVersion.findUnique({
      where: { id: versionId },
      include: {
        document: {
          include: {
            project: { include: { members: { include: { student: true } } } },
          },
        },
      },
    });
    if (!version) return res.status(404).json({ message: "Document version not found." });

    const accessible = await getAccessibleProject(req.user, version.document.projectId);
    if (!accessible) return res.status(404).json({ message: "Project not accessible." });

    let data = { status, comments, reviewedAt: new Date() };
    if (role === "FACULTY" || role === "ADMIN") {
      const faculty = await prisma.faculty.findUnique({ where: { userId } });
      data.facultyId = faculty?.id || version.document.project.facultyId || null;
    } else if (role === "MENTOR") {
      const mentor = await prisma.mentor.findUnique({ where: { userId } });
      data.mentorId = mentor?.id;
    }

    await prisma.documentVersion.update({ where: { id: versionId }, data });

    const notifType =
      status === "APPROVED"
        ? "DOCUMENT_APPROVED"
        : status === "REJECTED"
          ? "DOCUMENT_REJECTED"
          : "DOCUMENT_CHANGES_REQUIRED";
    const statusLabel = status.replace(/_/g, " ");

    for (const m of version.document.project.members) {
      await dispatchMultiChannel({
        dedupKey: `doc-reviewed-${versionId}-${status}-${Date.now()}-${m.studentId}`,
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
        title: `Document ${statusLabel}`,
        body: comments || `Your ${version.document.type} document (v${version.version}) has been ${statusLabel.toLowerCase()}.`,
        link: `/student/projects/${version.document.projectId}?tab=documents`,
        emailTemplate: "documentEvent",
        emailData: {
          projectTitle: version.document.project.title,
          docType: version.document.type,
          version: version.version,
          statusLabel,
        },
        metadata: {
          notificationType: notifType,
          projectId: version.document.projectId,
          eventId: versionId,
        },
      });
    }

    res.json({ message: "Review submitted." });
  } catch (err) { next(err); }
}

module.exports = { getDocuments, uploadDocument, reviewDocumentVersion };
