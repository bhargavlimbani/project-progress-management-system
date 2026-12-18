const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const { logActivity } = require("../services/activityLog.service");
const { scopeProjectWhere, facultyOf } = require("../services/access.service");
const { dispatchMultiChannel, getManualWhatsAppShareUrl } = require("../services/channelNotification.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../utils/safeFields");
const {
  generateStudentEvaluationPdf,
  generateProjectEvaluationPdf,
} = require("../services/export.service");

const REVIEW_TYPES = ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"];
const REVIEW_LABELS = {
  REVIEW_1: "Review 1",
  REVIEW_2: "Review 2",
  FINAL_REVIEW: "Final Review",
};

function normalizeReviewType(raw) {
  if (raw === undefined || raw === null || raw === "") return "FINAL_REVIEW";
  const val = String(raw).trim().toUpperCase();
  if (!REVIEW_TYPES.includes(val)) {
    throw ApiError.badRequest("Invalid reviewType. Must be REVIEW_1, REVIEW_2, or FINAL_REVIEW.");
  }
  return val;
}

/** Percentage → letter grade used across reports and the evaluation UI. */
function gradeFor(percentage) {
  if (percentage >= 90) return "A+";
  if (percentage >= 80) return "A";
  if (percentage >= 70) return "B+";
  if (percentage >= 60) return "B";
  if (percentage >= 50) return "C";
  if (percentage >= 40) return "D";
  return "F";
}

const evaluationInclude = {
  marks: { include: { criteria: true } },
  faculty: { include: { user: { select: SAFE_USER_SELECT } } },
  studentEvaluations: {
    include: {
      student: { select: STUDENT_SUMMARY_SELECT },
      marks: { include: { criteria: true } },
    },
  },
  project: {
    include: {
      subject: { select: { id: true, name: true, code: true } },
      domain: { select: { name: true } },
      mentor: { include: { user: { select: SAFE_USER_SELECT } } },
      members: {
        include: {
          student: { select: STUDENT_SUMMARY_SELECT },
        },
      },
    },
  },
};

/** Evaluations across every project the caller can see. */
const getEvaluations = asyncHandler(async (req, res) => {
  const projectScope = await scopeProjectWhere(req.user);
  const projectWhere = req.query.subjectId
    ? { AND: [projectScope, { subjectId: req.query.subjectId }] }
    : projectScope;

  const where = { project: projectWhere };
  if (req.query.projectId) where.projectId = req.query.projectId;
  if (req.query.reviewType) where.reviewType = normalizeReviewType(req.query.reviewType);

  // If a student calls the general list, only return published ones
  if (req.user.role === "STUDENT") {
    where.isPublished = true;
  }

  const evaluations = await prisma.evaluation.findMany({
    where,
    include: evaluationInclude,
    orderBy: [{ reviewType: "asc" }, { updatedAt: "desc" }],
  });

  // Filter student-private data if student caller
  if (req.user.role === "STUDENT") {
    const studentId = req.user.id;
    const sanitized = evaluations.map((e) => ({
      ...e,
      studentEvaluations: e.studentEvaluations.filter((se) => se.studentId === studentId),
    }));
    return res.json(sanitized);
  }

  res.json(evaluations);
});

/**
 * Evaluation sheet for one project and reviewType (REVIEW_1 | REVIEW_2 | FINAL_REVIEW).
 * Implements strict privacy boundary: students can NEVER see draft marks,
 * and can only see their own individual evaluation when published.
 */
const getProjectEvaluation = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const reviewType = normalizeReviewType(req.query.reviewType);

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      subject: true,
      faculty: { include: { user: { select: SAFE_USER_SELECT } } },
      mentor: { include: { user: { select: SAFE_USER_SELECT } } },
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
    },
  });
  if (!project) throw ApiError.notFound("Project not found or not accessible.");

  const [criteria, evaluation, allEvaluations] = await Promise.all([
    prisma.evaluationCriteria.findMany({
      where: { subjectId: project.subjectId, reviewType, isActive: true },
      orderBy: [{ scope: "asc" }, { name: "asc" }],
    }),
    prisma.evaluation.findUnique({
      where: { projectId_reviewType: { projectId, reviewType } },
      include: evaluationInclude,
    }),
    prisma.evaluation.findMany({
      where: { projectId },
      select: {
        id: true,
        reviewType: true,
        title: true,
        totalMarks: true,
        grade: true,
        isPublished: true,
        publishedAt: true,
        completedAt: true,
      },
      orderBy: { reviewType: "asc" },
    }),
  ]);

  const teamCriteria = criteria.filter((c) => c.scope === "TEAM");
  const individualCriteria = criteria.filter((c) => c.scope === "INDIVIDUAL");

  const teamMax = teamCriteria.reduce((sum, c) => sum + c.maxMarks, 0);
  const individualMax = individualCriteria.reduce((sum, c) => sum + c.maxMarks, 0);
  const maxTotal = criteria.reduce((sum, c) => sum + c.maxMarks, 0);

  const reviewsSummary = REVIEW_TYPES.map((rt) => {
    const ev = allEvaluations.find((e) => e.reviewType === rt);
    const published = Boolean(ev?.isPublished);
    if (req.user.role === "STUDENT") {
      return {
        reviewType: rt,
        label: REVIEW_LABELS[rt],
        exists: published,
        isPublished: published,
        publishedAt: published ? ev.publishedAt : null,
      };
    }
    return {
      reviewType: rt,
      label: REVIEW_LABELS[rt],
      exists: Boolean(ev),
      isPublished: published,
      totalMarks: ev?.totalMarks ?? null,
      grade: ev?.grade ?? null,
      publishedAt: ev?.publishedAt ?? null,
    };
  });

  // Student Access: if unpublished, hide draft results
  if (req.user.role === "STUDENT") {
    const studentId = req.user.id;
    if (!evaluation || !evaluation.isPublished) {
      return res.json({
        project: { id: project.id, title: project.title, subject: project.subject },
        reviewType,
        reviewLabel: REVIEW_LABELS[reviewType],
        reviewsSummary,
        criteria,
        maxTotal,
        teamMax,
        individualMax,
        isPublished: false,
        message: `${REVIEW_LABELS[reviewType]} results for this project are currently in draft and have not been published.`,
      });
    }

    // Student can only view their own student evaluation
    const myStudentEval = evaluation.studentEvaluations.find((se) => se.studentId === studentId);
    return res.json({
      project: { id: project.id, title: project.title, subject: project.subject },
      reviewType,
      reviewLabel: REVIEW_LABELS[reviewType],
      reviewsSummary,
      criteria,
      maxTotal,
      teamMax,
      individualMax,
      isPublished: true,
      evaluation: {
        id: evaluation.id,
        projectId: evaluation.projectId,
        reviewType: evaluation.reviewType,
        title: evaluation.title || REVIEW_LABELS[reviewType],
        totalMarks: evaluation.totalMarks,
        grade: evaluation.grade,
        isPublished: true,
        publishedAt: evaluation.publishedAt,
        facultyRemarks: evaluation.facultyRemarks,
        mentorRemarks: evaluation.mentorRemarks,
        marks: evaluation.marks, // common team marks
        studentEvaluations: myStudentEval ? [myStudentEval] : [],
      },
    });
  }

  res.json({
    project: {
      id: project.id,
      title: project.title,
      subject: project.subject,
      members: project.members,
      faculty: project.faculty,
      mentor: project.mentor,
    },
    reviewType,
    reviewLabel: REVIEW_LABELS[reviewType],
    reviewsSummary,
    criteria,
    teamCriteria,
    individualCriteria,
    maxTotal,
    teamMax,
    individualMax,
    evaluation,
  });
});

/**
 * Record or publish project and individual student marks for a specific reviewType.
 * Supports team marks, individual viva & contribution marks, and individual rubric criteria.
 * Publishing an intermediate review (REVIEW_1, REVIEW_2) does NOT mark project COMPLETED.
 */
const submitEvaluation = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const {
    reviewType: rawReviewType,
    title,
    marks, // backwards-compatible array of { criteriaId, marksAwarded }
    teamMarks, // { criteriaId, marksAwarded }
    studentEvaluations, // [{ studentId, vivaMarks, contributionMarks, marks: [{ criteriaId, marksAwarded }], feedback }]
    facultyRemarks,
    mentorRemarks,
    complete,
    publish,
  } = req.body;

  const reviewType = normalizeReviewType(rawReviewType ?? req.query.reviewType);
  const shouldPublish = Boolean(publish || complete);

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      subject: true,
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
    },
  });
  if (!project) throw ApiError.notFound("Project not found or not accessible.");

  const [criteria, existingEval] = await Promise.all([
    prisma.evaluationCriteria.findMany({
      where: { subjectId: project.subjectId, reviewType, isActive: true },
    }),
    prisma.evaluation.findUnique({
      where: { projectId_reviewType: { projectId, reviewType } },
      include: { studentEvaluations: true },
    }),
  ]);

  if (criteria.length === 0) {
    throw ApiError.badRequest(`No active rubric criteria configured for ${REVIEW_LABELS[reviewType]}.`);
  }

  if (existingEval?.isPublished && !shouldPublish) {
    throw ApiError.badRequest(`${REVIEW_LABELS[reviewType]} is already published and cannot be reverted to draft.`);
  }

  const criteriaById = new Map(criteria.map((c) => [c.id, c]));
  const memberIds = new Set(project.members.map((m) => m.studentId));

  // Combine team marks from either new `teamMarks` or legacy `marks`
  const incomingTeamMarks = teamMarks || marks || [];
  const fieldErrors = {};

  // Validate team marks against criteria scope, duplicates, and max
  const seenTeamCriteria = new Set();
  for (const m of incomingTeamMarks) {
    const criterion = criteriaById.get(m.criteriaId);
    if (!criterion) {
      fieldErrors[m.criteriaId || "teamMarks"] = `Unknown criterion for ${REVIEW_LABELS[reviewType]} in this subject.`;
      continue;
    }
    if (seenTeamCriteria.has(m.criteriaId)) {
      fieldErrors[m.criteriaId] = `Duplicate team criterion "${criterion.name}".`;
      continue;
    }
    seenTeamCriteria.add(m.criteriaId);

    if (criterion.scope !== "TEAM") {
      fieldErrors[m.criteriaId] = `${criterion.name} has INDIVIDUAL scope and cannot be scored as a team criterion.`;
      continue;
    }

    const awarded = Number(m.marksAwarded);
    if (!Number.isFinite(awarded) || awarded < 0 || awarded > criterion.maxMarks) {
      fieldErrors[m.criteriaId] = `${criterion.name} must be between 0 and ${criterion.maxMarks} marks.`;
    }
  }

  // Validate student-specific marks and membership if provided
  const incomingStudentEvals = Array.isArray(studentEvaluations) ? studentEvaluations : [];
  const seenStudentIds = new Set();
  for (const se of incomingStudentEvals) {
    if (!se?.studentId || !memberIds.has(se.studentId)) {
      fieldErrors[`student_${se?.studentId || "unknown"}`] = "Student is not a member of this project.";
      continue;
    }
    if (seenStudentIds.has(se.studentId)) {
      fieldErrors[`student_${se.studentId}`] = "Duplicate student evaluation entry.";
      continue;
    }
    seenStudentIds.add(se.studentId);

    const viva = se.vivaMarks === undefined || se.vivaMarks === null ? 0 : Number(se.vivaMarks);
    const contrib = se.contributionMarks === undefined || se.contributionMarks === null ? 0 : Number(se.contributionMarks);
    if (!Number.isFinite(viva) || viva < 0) {
      fieldErrors[`${se.studentId}_viva`] = "Viva marks must be zero or more.";
    }
    if (!Number.isFinite(contrib) || contrib < 0) {
      fieldErrors[`${se.studentId}_contrib`] = "Contribution marks must be zero or more.";
    }

    if (Array.isArray(se.marks)) {
      const seenIndCriteria = new Set();
      for (const sm of se.marks) {
        const crit = criteriaById.get(sm.criteriaId);
        if (!crit) {
          fieldErrors[`${se.studentId}_${sm.criteriaId || "unknown"}`] = `Unknown criterion for ${REVIEW_LABELS[reviewType]} in this subject.`;
          continue;
        }
        if (seenIndCriteria.has(sm.criteriaId)) {
          fieldErrors[`${se.studentId}_${sm.criteriaId}`] = `Duplicate criterion "${crit.name}" for student.`;
          continue;
        }
        seenIndCriteria.add(sm.criteriaId);

        if (crit.scope !== "INDIVIDUAL") {
          fieldErrors[`${se.studentId}_${sm.criteriaId}`] = `${crit.name} has TEAM scope and cannot be scored as an individual criterion.`;
          continue;
        }

        const awarded = Number(sm.marksAwarded);
        if (!Number.isFinite(awarded) || awarded < 0 || awarded > crit.maxMarks) {
          fieldErrors[`${se.studentId}_${sm.criteriaId}`] = `${crit.name} must be between 0 and ${crit.maxMarks} marks.`;
        }
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw ApiError.badRequest("Evaluation marks validation failed.", fieldErrors);
  }

  const teamTotalMarks = incomingTeamMarks.reduce((sum, m) => sum + Number(m.marksAwarded || 0), 0);
  const maxTotal = criteria.reduce((sum, c) => sum + c.maxMarks, 0);
  const faculty = await facultyOf(req.user);

  const result = await prisma.$transaction(async (tx) => {
    // 1. Upsert project-level evaluation for this reviewType
    const evalRecord = await tx.evaluation.upsert({
      where: { projectId_reviewType: { projectId, reviewType } },
      create: {
        projectId,
        reviewType,
        title: title || REVIEW_LABELS[reviewType],
        facultyId: faculty?.id ?? project.facultyId,
        totalMarks: teamTotalMarks,
        grade: gradeFor(maxTotal > 0 ? (teamTotalMarks / maxTotal) * 100 : 0),
        facultyRemarks: facultyRemarks || null,
        mentorRemarks: mentorRemarks || null,
        isPublished: shouldPublish,
        publishedAt: shouldPublish ? new Date() : null,
        publishedById: shouldPublish ? req.user.id : null,
        completedAt: shouldPublish ? new Date() : null,
      },
      update: {
        ...(title !== undefined && { title }),
        totalMarks: teamTotalMarks,
        grade: gradeFor(maxTotal > 0 ? (teamTotalMarks / maxTotal) * 100 : 0),
        ...(facultyRemarks !== undefined && { facultyRemarks }),
        ...(mentorRemarks !== undefined && { mentorRemarks }),
        ...(shouldPublish && {
          isPublished: true,
          publishedAt: existingEval?.publishedAt || new Date(),
          publishedById: existingEval?.publishedById || req.user.id,
          completedAt: existingEval?.completedAt || new Date(),
        }),
      },
    });

    // 2. Replace team marks
    await tx.evaluationMark.deleteMany({ where: { evaluationId: evalRecord.id } });
    if (incomingTeamMarks.length > 0) {
      await tx.evaluationMark.createMany({
        data: incomingTeamMarks.map((m) => ({
          evaluationId: evalRecord.id,
          criteriaId: m.criteriaId,
          marksAwarded: Number(m.marksAwarded || 0),
        })),
      });
    }

    // 3. Process each team member's individual evaluation
    for (const member of project.members) {
      const studentData = incomingStudentEvals.find((se) => se.studentId === member.studentId);
      const existingSe = existingEval?.studentEvaluations?.find((se) => se.studentId === member.studentId);
      const viva = Number(studentData?.vivaMarks || 0);
      const contrib = Number(studentData?.contributionMarks || 0);
      const indMarksList = studentData?.marks || [];

      const indCriteriaTotal = indMarksList.reduce((s, m) => s + Number(m.marksAwarded || 0), 0);
      // Student Total combines team score + individual viva/contrib/criteria
      const studentTotal = Math.min(maxTotal, teamTotalMarks + viva + contrib + indCriteriaTotal);
      const studentPct = maxTotal > 0 ? (studentTotal / maxTotal) * 100 : 0;
      const studentGrade = gradeFor(studentPct);
      const feedbackVal =
        studentData?.feedback !== undefined ? (studentData.feedback || null) : (existingSe?.feedback ?? null);

      const seRecord = await tx.studentEvaluation.upsert({
        where: {
          evaluationId_studentId: {
            evaluationId: evalRecord.id,
            studentId: member.studentId,
          },
        },
        create: {
          evaluationId: evalRecord.id,
          studentId: member.studentId,
          vivaMarks: viva,
          contributionMarks: contrib,
          totalMarks: studentTotal,
          percentage: Math.round(studentPct * 10) / 10,
          grade: studentGrade,
          feedback: feedbackVal,
          isPublished: shouldPublish,
          publishedAt: shouldPublish ? new Date() : null,
        },
        update: {
          vivaMarks: viva,
          contributionMarks: contrib,
          totalMarks: studentTotal,
          percentage: Math.round(studentPct * 10) / 10,
          grade: studentGrade,
          feedback: feedbackVal,
          ...(shouldPublish && { isPublished: true, publishedAt: existingSe?.publishedAt || new Date() }),
        },
      });

      // Individual rubric marks
      await tx.studentEvaluationMark.deleteMany({ where: { studentEvaluationId: seRecord.id } });
      if (indMarksList.length > 0) {
        await tx.studentEvaluationMark.createMany({
          data: indMarksList.map((m) => ({
            studentEvaluationId: seRecord.id,
            criteriaId: m.criteriaId,
            marksAwarded: Number(m.marksAwarded || 0),
          })),
        });
      }
    }

    // 4. Only FINAL_REVIEW publication marks project COMPLETED; intermediate reviews keep project active
    if (shouldPublish && reviewType === "FINAL_REVIEW") {
      await tx.project.update({
        where: { id: projectId },
        data: { status: "COMPLETED", progress: 100 },
      });
    }

    return tx.evaluation.findUnique({
      where: { id: evalRecord.id },
      include: evaluationInclude,
    });
  });

  // 5. If published, dispatch multi-channel notification to each student
  if (shouldPublish) {
    for (const member of project.members) {
      const se = result.studentEvaluations.find((s) => s.studentId === member.studentId);
      const student = member.student;

      const messageText = `Your ${REVIEW_LABELS[reviewType]} evaluation for "${project.title}" has been published. Sign in to SAPMS to view your marks and downloadable grade sheet.`;

      await dispatchMultiChannel({
        dedupKey: `evaluation-published-${result.id}-${student.id}`,
        channels: ["IN_APP", "EMAIL", "WHATSAPP"],
        recipient: {
          id: student.id,
          studentId: student.id,
          name: student.name,
          email: student.email,
          mobile: student.mobile,
          whatsappConsent: student.whatsappConsent,
          isStudent: true,
        },
        title: `${REVIEW_LABELS[reviewType]} Results Published`,
        body: messageText,
        link: `/student/projects/${projectId}?tab=evaluation&review=${reviewType}`,
        emailTemplate: "evaluationPublished",
        emailData: {
          projectTitle: project.title,
          reviewLabel: REVIEW_LABELS[reviewType],
        },
        whatsappTemplate: "evaluation_published",
        whatsappParams: [student.name, REVIEW_LABELS[reviewType], project.title],
        metadata: {
          notificationType: "MARKS_PUBLISHED",
          projectId,
          reviewType,
          eventId: result.id,
        },
      });
    }

    await logActivity({
      userId: req.user.id,
      projectId,
      action: "MARKS_PUBLISHED",
      entityType: "Evaluation",
      entityId: result.id,
      metadata: { reviewType, totalMarks: teamTotalMarks, maxTotal, publishedAt: new Date() },
    });
  } else {
    await logActivity({
      userId: req.user.id,
      projectId,
      action: "EVALUATION_DRAFT_SAVED",
      entityType: "Evaluation",
      entityId: result.id,
      metadata: { reviewType },
    });
  }

  res.json({
    ...result,
    maxTotal,
    isPublished: result.isPublished,
  });
});

/**
 * Add or update private faculty feedback for one specific student in a review,
 * recording full audit history and notifying ONLY the intended student (if published).
 */
const updateStudentPrivateFeedback = asyncHandler(async (req, res) => {
  const { projectId, studentId } = req.params;
  const { feedback, reviewType: rawReviewType } = req.body;
  const reviewType = normalizeReviewType(rawReviewType ?? req.query.reviewType);

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
    },
  });
  if (!project) throw ApiError.notFound("Project not found or not accessible.");

  const member = project.members.find((m) => m.studentId === studentId);
  if (!member) {
    throw ApiError.notFound("Student is not a member of this project.");
  }

  const faculty = await facultyOf(req.user);
  const trimmedFeedback = String(feedback).trim();

  const { evalRecord, seRecord, previousFeedback } = await prisma.$transaction(async (tx) => {
    let evaluation = await tx.evaluation.findUnique({
      where: { projectId_reviewType: { projectId, reviewType } },
    });

    if (!evaluation) {
      evaluation = await tx.evaluation.create({
        data: {
          projectId,
          reviewType,
          title: REVIEW_LABELS[reviewType],
          facultyId: faculty?.id ?? project.facultyId,
          isPublished: false,
        },
      });
    }

    const existingSe = await tx.studentEvaluation.findUnique({
      where: {
        evaluationId_studentId: {
          evaluationId: evaluation.id,
          studentId,
        },
      },
    });

    const updatedSe = await tx.studentEvaluation.upsert({
      where: {
        evaluationId_studentId: {
          evaluationId: evaluation.id,
          studentId,
        },
      },
      create: {
        evaluationId: evaluation.id,
        studentId,
        feedback: trimmedFeedback,
        isPublished: evaluation.isPublished,
        publishedAt: evaluation.publishedAt,
      },
      update: {
        feedback: trimmedFeedback,
      },
      include: {
        student: { select: STUDENT_SUMMARY_SELECT },
      },
    });

    return {
      evalRecord: evaluation,
      seRecord: updatedSe,
      previousFeedback: existingSe?.feedback ?? null,
    };
  });

  await logActivity({
    userId: req.user.id,
    projectId,
    action: previousFeedback ? "PRIVATE_FEEDBACK_UPDATED" : "PRIVATE_FEEDBACK_ADDED",
    entityType: "StudentEvaluation",
    entityId: seRecord.id,
    metadata: {
      studentId,
      reviewType,
      isPublished: evalRecord.isPublished,
      previousFeedback,
      newFeedback: trimmedFeedback,
    },
  });

  // Notify ONLY the intended student, and only once the evaluation is published
  if (evalRecord.isPublished) {
    const student = member.student;
    await dispatchMultiChannel({
      dedupKey: `private-feedback-${seRecord.id}-${reviewType}-${Date.now()}`,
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
      title: `${REVIEW_LABELS[reviewType]}: Private Feedback Updated`,
      body: `Your faculty guide shared new private feedback for "${project.title}" (${REVIEW_LABELS[reviewType]}). Sign in to SAPMS to view it securely.`,
      link: `/student/projects/${projectId}?tab=evaluation&review=${reviewType}`,
      emailTemplate: "privateFeedback",
      emailData: {
        projectTitle: project.title,
        reviewLabel: REVIEW_LABELS[reviewType],
      },
      metadata: {
        notificationType: "PRIVATE_FEEDBACK",
        projectId,
        reviewType,
        studentId,
        eventId: seRecord.id,
      },
    });
  }

  res.json({
    message: evalRecord.isPublished
      ? "Private feedback saved and student notified."
      : "Private feedback saved in draft (student will see it once published).",
    studentEvaluation: seRecord,
    notified: Boolean(evalRecord.isPublished),
  });
});

/**
 * Preview & Download Individual Student Evaluation PDF Report.
 */
const getStudentEvaluationPdf = asyncHandler(async (req, res) => {
  const { projectId, studentId } = req.params;
  const reviewType = normalizeReviewType(req.query.reviewType);

  // Authorization: Student can only view their own PDF report, and only after publication
  if (req.user.role === "STUDENT" && req.user.id !== studentId) {
    throw ApiError.forbidden("You are only authorized to access your own evaluation report.");
  }

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      subject: true,
      faculty: { include: { user: { select: SAFE_USER_SELECT } } },
      mentor: { include: { user: { select: SAFE_USER_SELECT } } },
      members: { where: { studentId }, select: { id: true } },
    },
  });
  if (!project) throw ApiError.notFound("Project not accessible.");
  if (!project.members?.length) throw ApiError.notFound("Student is not a member of this project.");

  const [student, evaluation, criteria] = await Promise.all([
    prisma.student.findUnique({ where: { id: studentId }, select: STUDENT_SUMMARY_SELECT }),
    prisma.evaluation.findUnique({
      where: { projectId_reviewType: { projectId, reviewType } },
      include: {
        marks: { include: { criteria: true } },
        studentEvaluations: {
          where: { studentId },
          include: { marks: { include: { criteria: true } } },
        },
      },
    }),
    prisma.evaluationCriteria.findMany({
      where: { subjectId: project.subjectId, reviewType, isActive: true },
      orderBy: [{ scope: "asc" }, { name: "asc" }],
    }),
  ]);

  if (!student) throw ApiError.notFound("Student not found.");
  if (!evaluation) throw ApiError.notFound(`${REVIEW_LABELS[reviewType]} evaluation not found for this project.`);

  if (req.user.role === "STUDENT" && !evaluation.isPublished) {
    throw ApiError.forbidden("Evaluation results have not been published yet.");
  }

  const studentEval = evaluation.studentEvaluations[0];
  const maxTotal = criteria.reduce((s, c) => s + c.maxMarks, 0);

  // Merge marks into criteria list
  const criteriaList = criteria.map((c) => {
    let awarded = 0;
    if (c.scope === "TEAM") {
      const m = evaluation.marks.find((em) => em.criteriaId === c.id);
      awarded = m ? m.marksAwarded : 0;
    } else {
      const sm = studentEval?.marks?.find((em) => em.criteriaId === c.id);
      awarded = sm ? sm.marksAwarded : 0;
    }
    return { ...c, marksAwarded: awarded };
  });

  const pdfBuffer = await generateStudentEvaluationPdf({
    student,
    project,
    evaluation,
    studentEval,
    criteria: criteriaList,
    maxTotal,
    reviewType,
    reviewLabel: REVIEW_LABELS[reviewType],
    isPublished: evaluation.isPublished,
    facultyRemarks: evaluation.facultyRemarks,
  });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `inline; filename="evaluation-${reviewType.toLowerCase()}-${student.enrollmentNumber || student.id}.pdf"`
  );
  res.send(pdfBuffer);
});

/**
 * Preview & Download Team/Project Evaluation PDF Report.
 * Students are blocked from downloading team PDFs to protect teammates' individual marks.
 */
const getProjectEvaluationPdf = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const reviewType = normalizeReviewType(req.query.reviewType);

  if (req.user.role === "STUDENT") {
    throw ApiError.forbidden("Students are not authorized to access team evaluation PDFs.");
  }

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      subject: true,
      faculty: { include: { user: { select: SAFE_USER_SELECT } } },
      mentor: { include: { user: { select: SAFE_USER_SELECT } } },
      members: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
    },
  });
  if (!project) throw ApiError.notFound("Project not accessible.");

  const [evaluation, criteria] = await Promise.all([
    prisma.evaluation.findUnique({
      where: { projectId_reviewType: { projectId, reviewType } },
      include: {
        marks: { include: { criteria: true } },
        studentEvaluations: { include: { student: { select: STUDENT_SUMMARY_SELECT } } },
      },
    }),
    prisma.evaluationCriteria.findMany({
      where: { subjectId: project.subjectId, reviewType, isActive: true },
      orderBy: [{ scope: "asc" }, { name: "asc" }],
    }),
  ]);

  if (!evaluation) throw ApiError.notFound(`${REVIEW_LABELS[reviewType]} evaluation not yet created for this project.`);

  const maxTotal = criteria.reduce((s, c) => s + c.maxMarks, 0);

  const criteriaList = criteria.map((c) => {
    const m = evaluation.marks.find((em) => em.criteriaId === c.id);
    return { ...c, marksAwarded: m ? m.marksAwarded : 0 };
  });

  const membersSummary = project.members.map((m) => {
    const se = evaluation.studentEvaluations.find((s) => s.studentId === m.studentId);
    return {
      name: m.student.name,
      enrollmentNumber: m.student.enrollmentNumber,
      vivaMarks: se?.vivaMarks || 0,
      contributionMarks: se?.contributionMarks || 0,
      totalMarks: se?.totalMarks || 0,
      percentage: se?.percentage || 0,
      grade: se?.grade || "—",
    };
  });

  const pdfBuffer = await generateProjectEvaluationPdf({
    project,
    evaluation,
    criteria: criteriaList,
    members: membersSummary,
    maxTotal,
    reviewType,
    reviewLabel: REVIEW_LABELS[reviewType],
    isPublished: evaluation.isPublished,
  });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="project-evaluation-${reviewType.toLowerCase()}-${project.id}.pdf"`);
  res.send(pdfBuffer);
});

/**
 * Share student evaluation result via Email & provide fallback manual WhatsApp link.
 */
const shareStudentResult = asyncHandler(async (req, res) => {
  const { projectId, studentId } = req.params;
  const { channel, reviewType: rawReviewType } = req.body; // 'email' | 'whatsapp'
  const reviewType = normalizeReviewType(rawReviewType ?? req.query.reviewType);

  const scope = await scopeProjectWhere(req.user);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, scope] },
    include: {
      members: { where: { studentId }, select: { id: true } },
    },
  });
  if (!project) throw ApiError.notFound("Project not found or not accessible.");
  if (!project.members?.length) throw ApiError.notFound("Student is not a member of this project.");

  const student = await prisma.student.findUnique({ where: { id: studentId }, select: STUDENT_SUMMARY_SELECT });
  if (!student) throw ApiError.notFound("Student not found.");

  const evaluation = await prisma.evaluation.findUnique({
    where: { projectId_reviewType: { projectId, reviewType } },
    include: {
      project: true,
      studentEvaluations: { where: { studentId } },
    },
  });
  if (!evaluation || !evaluation.isPublished) {
    throw ApiError.badRequest(`Cannot share unpublished ${REVIEW_LABELS[reviewType]} evaluation results.`);
  }

  const se = evaluation.studentEvaluations[0];
  const shareMessage =
    `🎓 *Official ${REVIEW_LABELS[reviewType]} Evaluation & Grade Report*\n\n` +
    `*Project:* ${evaluation.project.title}\n` +
    `*Review:* ${REVIEW_LABELS[reviewType]}\n` +
    `*Student:* ${student.name} (${student.enrollmentNumber || ""})\n` +
    `*Total Score:* ${se?.totalMarks || 0} marks (${se?.percentage || 0}%)\n` +
    `*Grade:* ${se?.grade || "—"}\n` +
    (se?.vivaMarks ? `*Viva Marks:* ${se.vivaMarks}\n` : "") +
    (se?.contributionMarks ? `*Contribution:* ${se.contributionMarks}\n` : "") +
    `*Faculty/Mentor Feedback:* ${se?.feedback || "Completed successfully."}\n\n` +
    `📎 _Official Evaluation PDF report downloaded to device — attach file below._`;

  if (channel === "email" || !channel) {
    await dispatchMultiChannel({
      dedupKey: `manual-share-email-${projectId}-${reviewType}-${studentId}-${Date.now()}`,
      channels: ["EMAIL", "IN_APP"],
      recipient: {
        id: student.id,
        studentId: student.id,
        name: student.name,
        email: student.email,
        mobile: student.mobile,
        isStudent: true,
      },
      title: `Your ${REVIEW_LABELS[reviewType]} Evaluation Result`,
      body: shareMessage,
      link: `/student/projects/${projectId}?tab=evaluation&review=${reviewType}`,
    });
  }

  // Generate fallback WhatsApp link
  const whatsAppUrl = getManualWhatsAppShareUrl({
    phone: student.mobile,
    message: shareMessage,
  });

  await logActivity({
    userId: req.user.id,
    projectId,
    action: "EVALUATION_SHARED",
    entityType: "Evaluation",
    entityId: evaluation.id,
    metadata: { studentId, reviewType, channel: channel || "email" },
  });

  res.json({
    message: "Evaluation shared successfully.",
    whatsAppUrl,
  });
});

// ── Criteria configuration (Admin) ──────────────────────────────

const getCriteria = asyncHandler(async (req, res) => {
  const { subjectId } = req.params;
  const hasReviewFilter = req.query.reviewType !== undefined && req.query.reviewType !== "";
  const reviewType = hasReviewFilter ? normalizeReviewType(req.query.reviewType) : null;

  const allCriteria = await prisma.evaluationCriteria.findMany({
    where: {
      subjectId,
      ...(reviewType ? { reviewType } : {}),
    },
    orderBy: [{ reviewType: "asc" }, { scope: "asc" }, { name: "asc" }],
  });

  if (reviewType) {
    return res.json({
      reviewType,
      reviewLabel: REVIEW_LABELS[reviewType],
      criteria: allCriteria,
      totalMarks: allCriteria.filter((c) => c.isActive).reduce((s, c) => s + c.maxMarks, 0),
    });
  }

  const criteriaByReview = {};
  const totalsByReview = {};
  for (const rt of REVIEW_TYPES) {
    const list = allCriteria.filter((c) => c.reviewType === rt);
    criteriaByReview[rt] = list;
    totalsByReview[rt] = list.filter((c) => c.isActive).reduce((s, c) => s + c.maxMarks, 0);
  }

  const defaultCriteria = criteriaByReview.FINAL_REVIEW;
  res.json({
    reviewType: "FINAL_REVIEW",
    criteria: defaultCriteria,
    totalMarks: totalsByReview.FINAL_REVIEW,
    criteriaByReview,
    totalsByReview,
  });
});

const upsertCriteria = asyncHandler(async (req, res) => {
  const { subjectId } = req.params;
  const { criteria, reviewType: rawReviewType } = req.body;
  const reviewType = normalizeReviewType(rawReviewType ?? req.query.reviewType);

  const subject = await prisma.subject.findUnique({ where: { id: subjectId } });
  if (!subject) throw ApiError.notFound("Subject not found.");

  // If FACULTY calls via subject route, enforce assignment to this subject
  if (req.user.role === "FACULTY") {
    const faculty = await facultyOf(req.user);
    const assigned = faculty
      ? await prisma.facultySubject.findUnique({
          where: { facultyId_subjectId: { facultyId: faculty.id, subjectId } },
        })
      : null;
    if (!assigned) {
      throw ApiError.forbidden("You are not authorized to configure criteria for this subject.");
    }
  }

  // Validate duplicate criterion names & scope
  const seenNames = new Set();
  for (const c of criteria) {
    const trimmed = String(c.name || "").trim();
    const key = trimmed.toLowerCase();
    if (!trimmed) {
      throw ApiError.badRequest("Every criterion must have a name.");
    }
    if (seenNames.has(key)) {
      throw ApiError.badRequest(`Duplicate criterion "${trimmed}" in ${REVIEW_LABELS[reviewType]}.`);
    }
    seenNames.add(key);

    if (c.scope !== undefined && c.scope !== null && c.scope !== "TEAM" && c.scope !== "INDIVIDUAL") {
      throw ApiError.badRequest(`Invalid scope "${c.scope}" for criterion "${trimmed}".`);
    }
    const max = Number(c.maxMarks);
    if (!Number.isFinite(max) || max <= 0) {
      throw ApiError.badRequest(`Max marks for "${trimmed}" must be greater than 0.`);
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.evaluationCriteria.findMany({
      where: { subjectId, reviewType },
      include: { _count: { select: { marks: true, studentMarks: true } } },
    });

    const incomingNames = new Set(criteria.map((c) => c.name.trim()));

    for (const old of existing) {
      if (incomingNames.has(old.name)) continue;
      if (old._count.marks > 0 || old._count.studentMarks > 0) {
        await tx.evaluationCriteria.update({ where: { id: old.id }, data: { isActive: false } });
      } else {
        await tx.evaluationCriteria.delete({ where: { id: old.id } });
      }
    }

    for (const c of criteria) {
      const trimmedName = c.name.trim();
      await tx.evaluationCriteria.upsert({
        where: { subjectId_reviewType_name: { subjectId, reviewType, name: trimmedName } },
        create: {
          subjectId,
          reviewType,
          name: trimmedName,
          description: c.description || null,
          maxMarks: Number(c.maxMarks),
          scope: c.scope === "INDIVIDUAL" ? "INDIVIDUAL" : "TEAM",
          isActive: true,
        },
        update: {
          description: c.description || null,
          maxMarks: Number(c.maxMarks),
          scope: c.scope === "INDIVIDUAL" ? "INDIVIDUAL" : "TEAM",
          isActive: true,
        },
      });
    }

    return tx.evaluationCriteria.findMany({
      where: { subjectId, reviewType },
      orderBy: [{ scope: "asc" }, { name: "asc" }],
    });
  });

  await logActivity({
    userId: req.user.id,
    action: "EVALUATION_CRITERIA_UPDATED",
    entityType: "Subject",
    entityId: subjectId,
    metadata: { reviewType },
  });

  res.json({
    reviewType,
    reviewLabel: REVIEW_LABELS[reviewType],
    criteria: result,
    totalMarks: result.filter((c) => c.isActive).reduce((s, c) => s + c.maxMarks, 0),
  });
});

module.exports = {
  getEvaluations,
  getProjectEvaluation,
  submitEvaluation,
  updateStudentPrivateFeedback,
  getCriteria,
  upsertCriteria,
  getStudentEvaluationPdf,
  getProjectEvaluationPdf,
  shareStudentResult,
  gradeFor,
  normalizeReviewType,
  REVIEW_TYPES,
  REVIEW_LABELS,
};
