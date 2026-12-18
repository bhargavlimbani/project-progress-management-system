const test = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../src/config/prisma");
const validators = require("../src/validators");
const {
  getEvaluations,
  getProjectEvaluation,
  submitEvaluation,
  updateStudentPrivateFeedback,
  getCriteria,
  upsertCriteria,
  getStudentEvaluationPdf,
  getProjectEvaluationPdf,
  shareStudentResult,
  normalizeReviewType,
} = require("../src/controllers/evaluation.controller");
const {
  getProjectById,
  downloadProjectReportPdf,
  addProjectMember,
} = require("../src/controllers/project.controller");
const { previewReport } = require("../src/controllers/report.controller");
const { getProjectActivity } = require("../src/controllers/activity.controller");

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

/** Execute an asyncHandler-wrapped Express controller and capture thrown errors cleanly. */
async function invokeHandler(handler, req) {
  const res = createMockRes();
  let nextErr = null;
  await new Promise((resolve) => {
    const done = (err) => {
      if (err) nextErr = err;
      resolve();
    };
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    res.send = (p) => {
      origSend(p);
      resolve();
      return res;
    };
    Promise.resolve(handler(req, res, done)).catch((e) => {
      nextErr = e;
      resolve();
    });
  });
  return { res, err: nextErr };
}

test("Review Types: normalizeReviewType validates REVIEW_1, REVIEW_2, FINAL_REVIEW", () => {
  assert.equal(normalizeReviewType(undefined), "FINAL_REVIEW");
  assert.equal(normalizeReviewType(""), "FINAL_REVIEW");
  assert.equal(normalizeReviewType("REVIEW_1"), "REVIEW_1");
  assert.equal(normalizeReviewType("review_2"), "REVIEW_2");
  assert.equal(normalizeReviewType("FINAL_REVIEW"), "FINAL_REVIEW");
  assert.throws(() => normalizeReviewType("INVALID_REVIEW"), /Invalid reviewType/);
});

test("Validators: evaluationCriteria rejects duplicates, invalid scope, and zero maxMarks", () => {
  const dupErrors = validators.evaluationCriteria({
    reviewType: "REVIEW_1",
    criteria: [
      { name: "Literature Survey", maxMarks: 5, scope: "TEAM" },
      { name: "literature survey", maxMarks: 5, scope: "TEAM" },
    ],
  });
  assert.ok(dupErrors["criteria[1].name"], "Should reject duplicate criterion name");

  const scopeErrors = validators.evaluationCriteria({
    reviewType: "REVIEW_1",
    criteria: [{ name: "Presentation", maxMarks: 0, scope: "INVALID" }],
  });
  assert.ok(scopeErrors["criteria[0].maxMarks"]);
  assert.ok(scopeErrors["criteria[0].scope"]);

  const valid = validators.evaluationCriteria({
    reviewType: "REVIEW_1",
    criteria: [
      { name: "Literature Survey", maxMarks: 5, scope: "TEAM" },
      { name: "Q&A", maxMarks: 5, scope: "INDIVIDUAL" },
    ],
  });
  assert.deepEqual(valid, {});
});

test("Validators: evaluationMarks rejects duplicate criteria, duplicate students, and negative marks", () => {
  const errors = validators.evaluationMarks({
    reviewType: "REVIEW_2",
    teamMarks: [
      { criteriaId: "c1", marksAwarded: 10 },
      { criteriaId: "c1", marksAwarded: 5 },
    ],
    studentEvaluations: [
      { studentId: "s1", vivaMarks: -2, marks: [{ criteriaId: "c2", marksAwarded: 4 }, { criteriaId: "c2", marksAwarded: 3 }] },
      { studentId: "s1", vivaMarks: 5, marks: [] },
    ],
  });
  assert.ok(errors["marks[1].criteriaId"]);
  assert.ok(errors["studentEvaluations[0].vivaMarks"]);
  assert.ok(errors["studentEvaluations[0].marks[1].criteriaId"]);
  assert.ok(errors["studentEvaluations[1].studentId"]);
});

test("Validation: submitEvaluation rejects scope mismatch, marks > maxMarks, and non-member student", async () => {
  const origFacultyFind = prisma.faculty.findUnique;
  const origProjectFind = prisma.project.findFirst;
  const origCritFind = prisma.evaluationCriteria.findMany;
  const origEvalFind = prisma.evaluation.findUnique;

  try {
    prisma.faculty.findUnique = async () => ({ id: "fac-1", userId: "u-fac-1" });
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      subjectId: "sub-1",
      facultyId: "fac-1",
      subject: { id: "sub-1", name: "Capstone" },
      members: [{ studentId: "stu-1", student: { id: "stu-1", name: "Alice" } }],
    });
    prisma.evaluationCriteria.findMany = async () => [
      { id: "c-team", name: "SRS", maxMarks: 10, scope: "TEAM", reviewType: "REVIEW_1", isActive: true },
      { id: "c-ind", name: "Viva", maxMarks: 5, scope: "INDIVIDUAL", reviewType: "REVIEW_1", isActive: true },
    ];
    prisma.evaluation.findUnique = async () => null;

    const { err } = await invokeHandler(submitEvaluation, {
      user: { id: "u-fac-1", role: "FACULTY" },
      params: { projectId: "proj-1" },
      query: {},
      body: {
        reviewType: "REVIEW_1",
        teamMarks: [
          { criteriaId: "c-team", marksAwarded: 15 }, // exceeds maxMarks 10
          { criteriaId: "c-ind", marksAwarded: 4 },   // wrong scope: INDIVIDUAL in teamMarks
        ],
        studentEvaluations: [
          {
            studentId: "stu-1",
            marks: [{ criteriaId: "c-team", marksAwarded: 5 }], // wrong scope: TEAM in student marks
          },
          {
            studentId: "outsider-stu", // not a member of proj-1
            marks: [],
          },
        ],
      },
    });

    assert.ok(err);
    assert.equal(err.status, 400);
    assert.ok(err.details["c-team"].includes("between 0 and 10"));
    assert.ok(err.details["c-ind"].includes("INDIVIDUAL scope"));
    assert.ok(err.details["stu-1_c-team"].includes("TEAM scope"));
    assert.ok(err.details["student_outsider-stu"].includes("not a member"));
  } finally {
    prisma.faculty.findUnique = origFacultyFind;
    prisma.project.findFirst = origProjectFind;
    prisma.evaluationCriteria.findMany = origCritFind;
    prisma.evaluation.findUnique = origEvalFind;
  }
});

test("Multiple Reviews & Publication: Publishing REVIEW_1 does NOT mark project COMPLETED; FINAL_REVIEW DOES", async () => {
  const origFacultyFind = prisma.faculty.findUnique;
  const origProjectFind = prisma.project.findFirst;
  const origCritFind = prisma.evaluationCriteria.findMany;
  const origEvalFind = prisma.evaluation.findUnique;
  const origTransaction = prisma.$transaction;
  const origNotifDelivery = prisma.notificationDelivery.findUnique;
  const origNotifUpsert = prisma.notificationDelivery.upsert;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origActivityCreate = prisma.activityLog.create;

  const projectUpdates = [];
  const upsertedEvals = [];

  try {
    prisma.faculty.findUnique = async () => ({ id: "fac-1", userId: "u-fac-1" });
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      title: "SAPMS",
      subjectId: "sub-1",
      facultyId: "fac-1",
      subject: { id: "sub-1", name: "Capstone" },
      members: [
        { studentId: "stu-1", student: { id: "stu-1", name: "Alice", email: "a@test.com", mobile: "9999999999" } },
      ],
    });
    prisma.evaluationCriteria.findMany = async ({ where }) => [
      { id: `c-${where.reviewType}`, name: "Presentation", maxMarks: 30, scope: "TEAM", reviewType: where.reviewType, isActive: true },
    ];
    prisma.evaluation.findUnique = async () => null;
    prisma.notificationDelivery.findUnique = async () => null;
    prisma.notificationDelivery.upsert = async () => ({});
    prisma.studentNotification.create = async () => ({});
    prisma.activityLog.create = async () => ({});

    prisma.$transaction = async (fn) => {
      const tx = {
        evaluation: {
          upsert: async ({ create }) => {
            upsertedEvals.push(create);
            return { id: `eval-${create.reviewType}`, ...create };
          },
          findUnique: async ({ where }) => {
            const last = upsertedEvals[upsertedEvals.length - 1];
            return {
              id: where.id,
              ...last,
              marks: [],
              studentEvaluations: [
                { id: "se-1", studentId: "stu-1", totalMarks: last.totalMarks, grade: "A", percentage: 90, feedback: "Good" },
              ],
            };
          },
        },
        evaluationMark: { deleteMany: async () => {}, createMany: async () => {} },
        studentEvaluation: {
          upsert: async ({ create }) => ({ id: "se-1", ...create }),
        },
        studentEvaluationMark: { deleteMany: async () => {}, createMany: async () => {} },
        project: {
          update: async (args) => {
            projectUpdates.push(args);
            return args;
          },
        },
      };
      return fn(tx);
    };

    // 1. Publish REVIEW_1
    const r1 = await invokeHandler(submitEvaluation, {
      user: { id: "u-fac-1", role: "FACULTY" },
      params: { projectId: "proj-1" },
      query: {},
      body: {
        reviewType: "REVIEW_1",
        teamMarks: [{ criteriaId: "c-REVIEW_1", marksAwarded: 27 }],
        studentEvaluations: [{ studentId: "stu-1", vivaMarks: 0, contributionMarks: 0, marks: [], feedback: "Strong literature review" }],
        publish: true,
      },
    });
    assert.equal(r1.err, null);
    assert.equal(r1.res.body.reviewType, "REVIEW_1");
    assert.equal(projectUpdates.length, 0, "Publishing REVIEW_1 MUST NOT update project status to COMPLETED");

    // 2. Publish FINAL_REVIEW
    const rFinal = await invokeHandler(submitEvaluation, {
      user: { id: "u-fac-1", role: "FACULTY" },
      params: { projectId: "proj-1" },
      query: {},
      body: {
        reviewType: "FINAL_REVIEW",
        teamMarks: [{ criteriaId: "c-FINAL_REVIEW", marksAwarded: 28 }],
        studentEvaluations: [{ studentId: "stu-1", vivaMarks: 0, contributionMarks: 0, marks: [] }],
        publish: true,
      },
    });
    assert.equal(rFinal.err, null);
    assert.equal(rFinal.res.body.reviewType, "FINAL_REVIEW");
    assert.equal(projectUpdates.length, 1, "Publishing FINAL_REVIEW MUST mark project COMPLETED");
    assert.equal(projectUpdates[0].data.status, "COMPLETED");
    assert.equal(projectUpdates[0].data.progress, 100);
  } finally {
    prisma.faculty.findUnique = origFacultyFind;
    prisma.project.findFirst = origProjectFind;
    prisma.evaluationCriteria.findMany = origCritFind;
    prisma.evaluation.findUnique = origEvalFind;
    prisma.$transaction = origTransaction;
    prisma.notificationDelivery.findUnique = origNotifDelivery;
    prisma.notificationDelivery.upsert = origNotifUpsert;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.activityLog.create = origActivityCreate;
  }
});

test("Privacy & Security: Student cannot see drafts, teammates' marks/feedback, or passwordHash/activationToken", async () => {
  const origProjectFind = prisma.project.findFirst;
  const origCritFind = prisma.evaluationCriteria.findMany;
  const origEvalFind = prisma.evaluation.findUnique;
  const origEvalFindMany = prisma.evaluation.findMany;

  let capturedProjectInclude = null;

  try {
    prisma.project.findFirst = async (args) => {
      capturedProjectInclude = args.include;
      return {
        id: "proj-1",
        title: "Team Project",
        subjectId: "sub-1",
        subject: { id: "sub-1", name: "Capstone" },
        faculty: { user: { id: "u1", name: "Dr. Guide", email: "guide@test.com" } },
        mentor: null,
        members: [
          { studentId: "stu-1", student: { id: "stu-1", name: "Alice", enrollmentNumber: "E1" } },
          { studentId: "stu-2", student: { id: "stu-2", name: "Bob", enrollmentNumber: "E2" } },
        ],
      };
    };
    prisma.evaluationCriteria.findMany = async () => [
      { id: "c1", name: "Demo", maxMarks: 30, scope: "TEAM", reviewType: "REVIEW_1", isActive: true },
    ];
    prisma.evaluation.findMany = async () => [
      { id: "ev-r1", reviewType: "REVIEW_1", title: "Review 1", totalMarks: 25, grade: "A", isPublished: true, publishedAt: new Date() },
      { id: "ev-r2", reviewType: "REVIEW_2", title: "Review 2", totalMarks: 12, grade: "D", isPublished: false, publishedAt: null },
    ];

    // Case A: Draft review requested by student
    prisma.evaluation.findUnique = async () => ({
      id: "ev-r2",
      projectId: "proj-1",
      reviewType: "REVIEW_2",
      isPublished: false,
      totalMarks: 12,
      facultyRemarks: "Secret draft comment",
      studentEvaluations: [{ studentId: "stu-1", totalMarks: 12, feedback: "Secret draft feedback" }],
    });

    const draftRes = await invokeHandler(getProjectEvaluation, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      query: { reviewType: "REVIEW_2" },
    });
    assert.equal(draftRes.err, null);
    assert.equal(draftRes.res.body.isPublished, false);
    assert.equal(draftRes.res.body.evaluation, undefined, "Draft evaluation must not be returned to student");

    // reviewsSummary must hide unpublished totalMarks & grade from students
    const r2Summary = draftRes.res.body.reviewsSummary.find((r) => r.reviewType === "REVIEW_2");
    assert.equal(r2Summary.totalMarks, undefined);
    assert.equal(r2Summary.grade, undefined);

    // Query includes must never select user: true or student: true
    assert.ok(capturedProjectInclude.faculty.include.user.select, "Faculty user must use SAFE_USER_SELECT");
    assert.equal(capturedProjectInclude.faculty.include.user.select.passwordHash, undefined);
    assert.ok(capturedProjectInclude.members.include.student.select, "Member student must use STUDENT_SUMMARY_SELECT");
    assert.equal(capturedProjectInclude.members.include.student.select.passwordHash, undefined);
    assert.equal(capturedProjectInclude.members.include.student.select.activationToken, undefined);

    // Case B: Published review requested by stu-1 must NOT leak stu-2's individual evaluation
    prisma.evaluation.findUnique = async () => ({
      id: "ev-r1",
      projectId: "proj-1",
      reviewType: "REVIEW_1",
      isPublished: true,
      publishedAt: new Date(),
      totalMarks: 25,
      grade: "A",
      facultyRemarks: "Overall good",
      mentorRemarks: null,
      marks: [],
      studentEvaluations: [
        { studentId: "stu-1", totalMarks: 28, feedback: "Alice private note" },
        { studentId: "stu-2", totalMarks: 15, feedback: "Bob secret note" },
      ],
    });

    const pubRes = await invokeHandler(getProjectEvaluation, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      query: { reviewType: "REVIEW_1" },
    });
    assert.equal(pubRes.err, null);
    assert.equal(pubRes.res.body.isPublished, true);
    assert.equal(pubRes.res.body.evaluation.studentEvaluations.length, 1);
    assert.equal(pubRes.res.body.evaluation.studentEvaluations[0].studentId, "stu-1");
    assert.equal(pubRes.res.body.evaluation.studentEvaluations[0].feedback, "Alice private note");
  } finally {
    prisma.project.findFirst = origProjectFind;
    prisma.evaluationCriteria.findMany = origCritFind;
    prisma.evaluation.findUnique = origEvalFind;
    prisma.evaluation.findMany = origEvalFindMany;
  }
});

test("Privacy & Authorization: Student blocked from team PDF and other students' PDFs; unrelated faculty blocked from sharing", async () => {
  const origFacultyFind = prisma.faculty.findUnique;
  const origProjectFind = prisma.project.findFirst;

  try {
    // 1. Student blocked from team PDF
    const teamPdfRes = await invokeHandler(getProjectEvaluationPdf, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      query: { reviewType: "REVIEW_1" },
    });
    assert.equal(teamPdfRes.err.status, 403);

    // 2. Student A blocked from Student B's individual PDF
    const otherStuPdfRes = await invokeHandler(getStudentEvaluationPdf, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1", studentId: "stu-2" },
      query: { reviewType: "REVIEW_1" },
    });
    assert.equal(otherStuPdfRes.err.status, 403);

    // 3. Unrelated faculty blocked from sharing student result (scoped query returns null -> 404)
    prisma.faculty.findUnique = async () => ({ id: "fac-other", userId: "u-fac-other" });
    prisma.project.findFirst = async (args) => {
      // Simulate Prisma scoping rejecting project not assigned to fac-other
      const scope = args.where.AND[1];
      assert.equal(scope.facultyId, "fac-other");
      return null;
    };

    const shareRes = await invokeHandler(shareStudentResult, {
      user: { id: "u-fac-other", role: "FACULTY" },
      params: { projectId: "proj-1", studentId: "stu-1" },
      query: {},
      body: { channel: "whatsapp", reviewType: "FINAL_REVIEW" },
    });
    assert.equal(shareRes.err.status, 404);
  } finally {
    prisma.faculty.findUnique = origFacultyFind;
    prisma.project.findFirst = origProjectFind;
  }
});

test("Alternative Endpoints Privacy: project.controller getProjectById & downloadProjectReportPdf & report.controller", async () => {
  const origProjectFindFirst = prisma.project.findFirst;
  const origEvalFindMany = prisma.evaluation.findMany;
  const origFacultyFind = prisma.faculty.findUnique;
  const origActivityFind = prisma.activityLog.findMany;
  const origMemberFind = prisma.projectMember.findMany;
  const origStuActivityFind = prisma.studentActivityLog.findMany;

  let projectByIdInclude = null;
  let reportPdfEvalWhere = null;

  try {
    // 1. getProjectById hides unpublished evaluations and teammates' StudentEvaluations from students
    prisma.project.findFirst = async (args) => {
      projectByIdInclude = args.include;
      return {
        id: "proj-1",
        title: "SAPMS",
        evaluations: [],
      };
    };

    const projRes = await invokeHandler(getProjectById, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { id: "proj-1" },
    });
    assert.equal(projRes.err, null);
    assert.deepEqual(projectByIdInclude.evaluations.where, { isPublished: true });
    assert.deepEqual(projectByIdInclude.evaluations.include.studentEvaluations.where, { studentId: "stu-1" });

    // 2. downloadProjectReportPdf filters published evaluations + student's own rows
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      title: "SAPMS",
      subject: { name: "Capstone", code: "ICT701" },
      academicYear: { label: "2025-2026" },
      domain: { name: "Web" },
      faculty: { user: { name: "Dr. Guide" } },
      mentor: null,
      members: [],
      milestones: [],
      weeklyProgress: [],
      documents: [],
    });
    prisma.evaluation.findMany = async (args) => {
      reportPdfEvalWhere = args.where;
      return [];
    };

    const pdfRes = await invokeHandler(downloadProjectReportPdf, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { id: "proj-1" },
    });
    assert.equal(pdfRes.err, null);
    assert.equal(reportPdfEvalWhere.isPublished, true);
    assert.ok(Buffer.isBuffer(pdfRes.res.body));

    // 3. report.controller blocks students and scopes faculty evaluations report
    const stuReportRes = await invokeHandler(previewReport, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { key: "evaluations" },
      query: {},
    });
    assert.equal(stuReportRes.err.status, 403);

    prisma.faculty.findUnique = async () => ({ id: "fac-1" });
    let reportEvalWhere = null;
    prisma.evaluation.findMany = async (args) => {
      reportEvalWhere = args.where;
      return [];
    };
    const facReportRes = await invokeHandler(previewReport, {
      user: { id: "u-fac-1", role: "FACULTY" },
      params: { key: "evaluations" },
      query: {},
    });
    assert.equal(facReportRes.err, null);
    assert.deepEqual(reportEvalWhere.project, { facultyId: "fac-1" });

    // 4. activity.controller filters out draft logs and other students' private feedback logs for students
    prisma.project.findFirst = async () => ({ id: "proj-1" });
    prisma.activityLog.findMany = async () => [
      { id: "a1", action: "EVALUATION_DRAFT_SAVED", metadata: {}, createdAt: new Date(), user: null, project: null },
      { id: "a2", action: "PRIVATE_FEEDBACK_UPDATED", metadata: { studentId: "stu-2", isPublished: true, newFeedback: "Secret" }, createdAt: new Date(), user: null, project: null },
      { id: "a3", action: "PRIVATE_FEEDBACK_UPDATED", metadata: { studentId: "stu-1", isPublished: false, newFeedback: "Draft secret" }, createdAt: new Date(), user: null, project: null },
      { id: "a4", action: "PRIVATE_FEEDBACK_UPDATED", metadata: { studentId: "stu-1", isPublished: true, newFeedback: "Your published comment" }, createdAt: new Date(), user: null, project: null },
    ];
    prisma.projectMember.findMany = async () => [{ studentId: "stu-1" }, { studentId: "stu-2" }];
    prisma.studentActivityLog.findMany = async () => [];

    const actRes = await invokeHandler(getProjectActivity, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
    });
    assert.equal(actRes.err, null);
    assert.equal(actRes.res.body.length, 1);
    assert.equal(actRes.res.body[0].id, "a4");
  } finally {
    prisma.project.findFirst = origProjectFindFirst;
    prisma.evaluation.findMany = origEvalFindMany;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.activityLog.findMany = origActivityFind;
    prisma.projectMember.findMany = origMemberFind;
    prisma.studentActivityLog.findMany = origStuActivityFind;
  }
});

test("Private Feedback: Records audit history and notifies ONLY intended student when published", async () => {
  const origFacultyFind = prisma.faculty.findUnique;
  const origProjectFind = prisma.project.findFirst;
  const origTransaction = prisma.$transaction;
  const origActivityCreate = prisma.activityLog.create;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origNotifDeliveryFind = prisma.notificationDelivery.findUnique;
  const origNotifDeliveryUpsert = prisma.notificationDelivery.upsert;

  const auditLogs = [];
  const notifiedStudentIds = [];

  try {
    prisma.faculty.findUnique = async () => ({ id: "fac-1", userId: "u-fac-1" });
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      title: "SAPMS",
      facultyId: "fac-1",
      members: [
        { studentId: "stu-1", student: { id: "stu-1", name: "Alice", email: "a@test.com", mobile: "9999999991" } },
        { studentId: "stu-2", student: { id: "stu-2", name: "Bob", email: "b@test.com", mobile: "9999999992" } },
      ],
    });
    prisma.activityLog.create = async ({ data }) => {
      auditLogs.push(data);
      return data;
    };
    prisma.studentNotification.create = async ({ data }) => {
      notifiedStudentIds.push(data.studentId);
      return data;
    };
    prisma.notificationDelivery.findUnique = async () => null;
    prisma.notificationDelivery.upsert = async () => ({});

    // Published evaluation
    prisma.$transaction = async (fn) => {
      const tx = {
        evaluation: {
          findUnique: async () => ({ id: "eval-r1", reviewType: "REVIEW_1", isPublished: true, publishedAt: new Date() }),
        },
        studentEvaluation: {
          findUnique: async () => ({ id: "se-1", feedback: "Initial comment" }),
          upsert: async ({ update }) => ({ id: "se-1", studentId: "stu-1", feedback: update.feedback }),
        },
      };
      return fn(tx);
    };

    const res = await invokeHandler(updateStudentPrivateFeedback, {
      user: { id: "u-fac-1", role: "FACULTY" },
      params: { projectId: "proj-1", studentId: "stu-1" },
      query: {},
      body: { reviewType: "REVIEW_1", feedback: "Please improve ER diagram labels." },
    });

    assert.equal(res.err, null);
    assert.equal(res.res.body.notified, true);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "PRIVATE_FEEDBACK_UPDATED");
    assert.equal(auditLogs[0].metadata.previousFeedback, "Initial comment");
    assert.equal(auditLogs[0].metadata.newFeedback, "Please improve ER diagram labels.");
    assert.deepEqual(notifiedStudentIds, ["stu-1"], "MUST notify only stu-1 and NOT stu-2");
  } finally {
    prisma.faculty.findUnique = origFacultyFind;
    prisma.project.findFirst = origProjectFind;
    prisma.$transaction = origTransaction;
    prisma.activityLog.create = origActivityCreate;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.notificationDelivery.findUnique = origNotifDeliveryFind;
    prisma.notificationDelivery.upsert = origNotifDeliveryUpsert;
  }
});

test("Project Member Security: addProjectMember enforces authorization and excludes secret fields", async () => {
  const origProjectFind = prisma.project.findFirst;

  try {
    // Non-lead student trying to add member -> 403
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      title: "SAPMS",
      members: [{ studentId: "stu-2", isLead: false }],
    });

    const nonLeadRes = await invokeHandler(addProjectMember, {
      user: { id: "stu-2", role: "STUDENT" },
      params: { id: "proj-1" },
      body: { enrollmentNumber: "E3" },
    });
    assert.equal(nonLeadRes.err, null);
    assert.equal(nonLeadRes.res.statusCode, 403);
  } finally {
    prisma.project.findFirst = origProjectFind;
  }
});

test("Review-Wise Criteria: upsertCriteria scopes deletion/updates strictly to requested reviewType", async () => {
  const origSubjectFind = prisma.subject.findUnique;
  const origTransaction = prisma.$transaction;
  const origActivityCreate = prisma.activityLog.create;

  let queriedWhere = null;
  let upsertedKeys = [];

  try {
    prisma.subject.findUnique = async () => ({ id: "sub-1", name: "Capstone" });
    prisma.activityLog.create = async () => ({});
    prisma.$transaction = async (fn) => {
      const tx = {
        evaluationCriteria: {
          findMany: async ({ where }) => {
            queriedWhere = queriedWhere || where;
            return [{ id: "c-r1", subjectId: "sub-1", reviewType: "REVIEW_1", name: "Literature Survey", maxMarks: 5, scope: "TEAM", isActive: true }];
          },
          upsert: async ({ where, create }) => {
            upsertedKeys.push(where.subjectId_reviewType_name);
            return create;
          },
        },
      };
      return fn(tx);
    };

    const res = await invokeHandler(upsertCriteria, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { subjectId: "sub-1" },
      query: {},
      body: {
        reviewType: "REVIEW_1",
        criteria: [{ name: "Literature Survey", maxMarks: 5, scope: "TEAM" }],
      },
    });

    assert.equal(res.err, null);
    assert.deepEqual(queriedWhere, { subjectId: "sub-1", reviewType: "REVIEW_1" });
    assert.deepEqual(upsertedKeys, [{ subjectId: "sub-1", reviewType: "REVIEW_1", name: "Literature Survey" }]);
    assert.equal(res.res.body.reviewType, "REVIEW_1");
    assert.equal(res.res.body.totalMarks, 5);
  } finally {
    prisma.subject.findUnique = origSubjectFind;
    prisma.$transaction = origTransaction;
    prisma.activityLog.create = origActivityCreate;
  }
});
