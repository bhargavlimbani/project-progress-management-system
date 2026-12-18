const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const prisma = require("../src/config/prisma");
const { env } = require("../src/config/env");
const { authenticate, authenticateStudent, authorize } = require("../src/middleware/auth.middleware");
const { authenticateSocketHandshake } = require("../src/services/socket.service");
const { SAFE_USER_SELECT, STUDENT_SUMMARY_SELECT } = require("../src/utils/safeFields");
const {
  getWeeklyProgress,
  submitWeeklyProgress,
  reviewProgress,
  getProjectGitHubStats,
} = require("../src/controllers/weeklyProgress.controller");
const {
  getMilestones,
  createMilestone,
  updateMilestone,
  deleteMilestone,
  createFromTemplate,
} = require("../src/controllers/milestone.controller");
const {
  getProjects,
  createProject,
  submitProjectIdea,
  reviewProjectIdea,
  assignMentor,
} = require("../src/controllers/project.controller");
const { getAtRiskProjects } = require("../src/controllers/analytics.controller");
const { getDomains } = require("../src/controllers/domain.controller");
const { updateFaculty } = require("../src/controllers/faculty.controller");
const { updateMentor } = require("../src/controllers/mentor.controller");
const { setStudentActive } = require("../src/controllers/student.controller");
const { submitEvaluation } = require("../src/controllers/evaluation.controller");
const channelService = require("../src/services/channelNotification.service");
const emailService = require("../src/services/email.service");

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(p) {
      this.body = p;
      return this;
    },
  };
}

async function invokeHandler(handler, req) {
  const res = createMockRes();
  let err = null;
  let nextCalled = false;
  await new Promise((resolve) => {
    const origJson = res.json.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    Promise.resolve(
      handler(req, res, (e) => {
        nextCalled = true;
        if (e) err = e;
        resolve();
      })
    ).catch((e) => {
      err = e;
      resolve();
    });
  });
  return { res, err, nextCalled };
}

test("Auth Security: Deactivated or deleted users and students cannot use existing HTTP or Socket.IO tokens", async () => {
  const origUserFind = prisma.user.findUnique;
  const origStuFind = prisma.student.findUnique;

  try {
    const facToken = jwt.sign({ id: "u-fac", role: "FACULTY", email: "f@test.edu" }, env.jwt.accessSecret);
    const stuToken = jwt.sign({ id: "stu-1", role: "STUDENT", email: "s@test.edu" }, env.jwt.accessSecret);

    // Inactive staff -> 403 HTTP & Socket error
    prisma.user.findUnique = async () => ({ id: "u-fac", email: "f@test.edu", role: "FACULTY", name: "Fac", isActive: false });
    const httpInactiveUser = await invokeHandler(authenticate, { headers: { authorization: `Bearer ${facToken}` } });
    assert.equal(httpInactiveUser.nextCalled, false);
    assert.equal(httpInactiveUser.res.statusCode, 403);

    let sockErr = null;
    await authenticateSocketHandshake({ handshake: { auth: { token: facToken } } }, (e) => { sockErr = e || null; });
    assert.match(sockErr?.message || "", /deactivated/i);

    // Inactive student -> 403 HTTP (both authenticate & authenticateStudent) & Socket error
    prisma.student.findUnique = async () => ({ id: "stu-1", email: "s@test.edu", name: "Stu", enrollmentNumber: "E1", isActive: false });
    const httpInactiveStu = await invokeHandler(authenticateStudent, { headers: { authorization: `Bearer ${stuToken}` } });
    assert.equal(httpInactiveStu.nextCalled, false);
    assert.equal(httpInactiveStu.res.statusCode, 403);

    let sockStuErr = null;
    await authenticateSocketHandshake({ handshake: { auth: { token: stuToken } } }, (e) => { sockStuErr = e || null; });
    assert.match(sockStuErr?.message || "", /deactivated/i);

    // Deleted account -> 401
    prisma.user.findUnique = async () => null;
    const deletedUser = await invokeHandler(authenticate, { headers: { authorization: `Bearer ${facToken}` } });
    assert.equal(deletedUser.res.statusCode, 401);

    // Active accounts -> allowed and req.user/socket.user populated
    prisma.user.findUnique = async () => ({ id: "u-fac", email: "f@test.edu", role: "FACULTY", name: "Fac", isActive: true });
    const okHttp = await invokeHandler(authenticate, { headers: { authorization: `Bearer ${facToken}` } });
    assert.equal(okHttp.nextCalled, true);
    assert.equal(okHttp.err, null);

    let okSockErr = "unset";
    const sock = { handshake: { auth: { token: facToken } } };
    await authenticateSocketHandshake(sock, (e) => { okSockErr = e || null; });
    assert.equal(okSockErr, null);
    assert.equal(sock.user.id, "u-fac");
  } finally {
    prisma.user.findUnique = origUserFind;
    prisma.student.findUnique = origStuFind;
  }
});

test("Weekly Progress Authorization: Enforces project scope across read, submit, github-stats, and review", async () => {
  const origProjectFindFirst = prisma.project.findFirst;
  const origProjectFindUnique = prisma.project.findUnique;
  const origFacultyFind = prisma.faculty.findUnique;
  const origMentorFind = prisma.mentor.findUnique;
  const origWpFindUnique = prisma.weeklyProgress.findUnique;
  const origWpCreate = prisma.weeklyProgress.create;
  const origReviewCreate = prisma.progressReview.create;
  const origProjectUpdate = prisma.project.update;
  const origActivityCreate = prisma.activityLog.create;
  const origStuActivityCreate = prisma.studentActivityLog.create;
  const origStuFind = prisma.student.findUnique;
  const origSettingFind = prisma.systemSetting.findMany;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origNotifCreate = prisma.notification.create;
  const origStuNotifCreate = prisma.studentNotification.create;

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.deliveryStore = new Map();
    prisma.notificationDelivery.create = async ({ data }) => ({ id: "d1", ...data });
    prisma.notificationDelivery.update = async ({ data }) => data;
    prisma.notification.create = async ({ data }) => ({ id: "n1", ...data });
    prisma.studentNotification.create = async ({ data }) => ({ id: "sn1", ...data });
    prisma.activityLog.create = async () => ({});
    prisma.studentActivityLog.create = async () => ({});

    // 1. Read denied (404) when caller has no project access
    prisma.faculty.findUnique = async () => ({ id: "fac-other" });
    prisma.project.findFirst = async () => null;
    const unauthRead = await invokeHandler(getWeeklyProgress, {
      user: { id: "u-fac-other", role: "FACULTY" },
      params: { projectId: "proj-1" },
    });
    assert.equal(unauthRead.res.statusCode, 404);

    const unauthGh = await invokeHandler(getProjectGitHubStats, {
      user: { id: "u-fac-other", role: "FACULTY" },
      params: { projectId: "proj-1" },
      query: {},
    });
    assert.equal(unauthGh.res.statusCode, 404);

    // 2. Non-member student cannot submit progress for another team's project (403)
    prisma.project.findUnique = async () => ({
      id: "proj-1",
      title: "Other Team Project",
      currentWeek: 1,
      members: [{ studentId: "stu-owner" }],
    });
    const nonMemberSubmit = await invokeHandler(submitWeeklyProgress, {
      user: { id: "stu-intruder", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { weekNumber: 1, taskTitle: "Hack", description: "Desc", completedWork: "Work" },
    });
    assert.equal(nonMemberSubmit.res.statusCode, 403);

    // 3. Member student succeeds (201)
    prisma.student.findUnique = async () => ({ id: "stu-owner", name: "Alice", enrollmentNumber: "E1" });
    prisma.weeklyProgress.findUnique = async () => null;
    prisma.weeklyProgress.create = async ({ data }) => ({ id: "wp-1", ...data });
    prisma.project.update = async () => ({});
    const memberSubmit = await invokeHandler(submitWeeklyProgress, {
      user: { id: "stu-owner", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { weekNumber: 2, taskTitle: "API", description: "REST", completedWork: "Done" },
    });
    assert.equal(memberSubmit.res.statusCode, 201);

    // 4. Unassigned mentor cannot review another project's progress (403)
    prisma.weeklyProgress.findUnique = async () => ({
      id: "wp-1",
      projectId: "proj-1",
      weekNumber: 2,
      project: { id: "proj-1", title: "P1", facultyId: "fac-1", mentorId: "men-assigned", members: [] },
    });
    prisma.mentor.findUnique = async () => ({ id: "men-other" });
    prisma.project.findFirst = async () => null;
    const unauthReview = await invokeHandler(reviewProgress, {
      user: { id: "u-men-other", role: "MENTOR" },
      params: { progressId: "wp-1" },
      body: { status: "APPROVED", feedback: "Nice" },
    });
    assert.equal(unauthReview.res.statusCode, 403);

    // 5. Assigned mentor can review (200)
    prisma.mentor.findUnique = async () => ({ id: "men-assigned" });
    prisma.project.findFirst = async () => ({ id: "proj-1" });
    prisma.progressReview.create = async ({ data }) => ({ id: "rev-1", ...data });
    const okReview = await invokeHandler(reviewProgress, {
      user: { id: "u-men-assigned", role: "MENTOR" },
      params: { progressId: "wp-1" },
      body: { status: "APPROVED", feedback: "Verified" },
    });
    assert.equal(okReview.res.statusCode, 200);
  } finally {
    prisma.project.findFirst = origProjectFindFirst;
    prisma.project.findUnique = origProjectFindUnique;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.mentor.findUnique = origMentorFind;
    prisma.weeklyProgress.findUnique = origWpFindUnique;
    prisma.weeklyProgress.create = origWpCreate;
    prisma.progressReview.create = origReviewCreate;
    prisma.project.update = origProjectUpdate;
    prisma.activityLog.create = origActivityCreate;
    prisma.studentActivityLog.create = origStuActivityCreate;
    prisma.student.findUnique = origStuFind;
    prisma.systemSetting.findMany = origSettingFind;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notification.create = origNotifCreate;
    prisma.studentNotification.create = origStuNotifCreate;
  }
});

test("Milestones Auth & Progress Recalculation: Scopes all milestone endpoints and recalculates progress", async () => {
  const origProjectFindFirst = prisma.project.findFirst;
  const origProjectFindUnique = prisma.project.findUnique;
  const origProjectUpdate = prisma.project.update;
  const origFacultyFind = prisma.faculty.findUnique;
  const origMentorFind = prisma.mentor.findUnique;
  const origMsFindUnique = prisma.milestone.findUnique;
  const origMsFindMany = prisma.milestone.findMany;
  const origMsCreate = prisma.milestone.create;
  const origMsUpdate = prisma.milestone.update;
  const origMsDelete = prisma.milestone.delete;

  let milestoneState = [
    { id: "m1", projectId: "proj-1", weekNumber: 1, title: "Init", weight: 50, status: "PENDING" },
    { id: "m2", projectId: "proj-1", weekNumber: 2, title: "Build", weight: 50, status: "APPROVED" },
  ];
  let lastProgressUpdate = null;

  try {
    // Unauthorized read blocked (404)
    prisma.project.findFirst = async () => null;
    prisma.faculty.findUnique = async () => ({ id: "fac-unassigned" });
    const unauthList = await invokeHandler(getMilestones, {
      user: { id: "u-fac-un", role: "FACULTY" },
      params: { projectId: "proj-1" },
    });
    assert.equal(unauthList.res.statusCode, 404);

    // Unauthorized write/delete blocked (403)
    prisma.project.findUnique = async (args) => {
      if (args?.include?.milestones) {
        return {
          id: "proj-1",
          title: "SAPMS",
          status: "IN_PROGRESS",
          currentWeek: 1,
          subject: { durationWeeks: 8 },
          milestones: milestoneState,
          weeklyProgress: [],
          members: [],
        };
      }
      return { id: "proj-1" };
    };
    const unauthCreate = await invokeHandler(createMilestone, {
      user: { id: "u-fac-un", role: "FACULTY" },
      params: { projectId: "proj-1" },
      body: { weekNumber: 3, title: "Test", weight: 20 },
    });
    assert.equal(unauthCreate.res.statusCode, 403);

    prisma.milestone.findUnique = async () => milestoneState[0];
    const unauthDelete = await invokeHandler(deleteMilestone, {
      user: { id: "u-fac-un", role: "FACULTY" },
      params: { id: "m1" },
    });
    assert.equal(unauthDelete.res.statusCode, 403);

    // Mentor status-only enforcement (cannot overwrite title/weight)
    prisma.mentor.findUnique = async () => ({ id: "men-1" });
    prisma.project.findFirst = async () => ({ id: "proj-1" });
    let capturedMentorUpdate = null;
    prisma.project.update = async ({ data }) => {
      lastProgressUpdate = data.progress;
      return data;
    };
    prisma.milestone.update = async ({ data }) => {
      capturedMentorUpdate = data;
      milestoneState[0] = { ...milestoneState[0], ...data };
      return milestoneState[0];
    };
    const mentorUpd = await invokeHandler(updateMilestone, {
      user: { id: "u-men", role: "MENTOR" },
      params: { id: "m1" },
      body: { status: "APPROVED", weight: 99, title: "Hijacked" },
    });
    assert.equal(mentorUpd.res.statusCode, 200);
    assert.equal(capturedMentorUpdate.weight, undefined);
    assert.equal(capturedMentorUpdate.title, undefined);
    assert.equal(capturedMentorUpdate.status, "APPROVED");
    // m1 (50) + m2 (50) both APPROVED -> 100% recalculated
    assert.equal(lastProgressUpdate, 100);

    // Faculty deletes m1 -> only m2 APPROVED (100% of remaining 50 weight), or reject m2 -> 0%
    prisma.faculty.findUnique = async () => ({ id: "fac-owner" });
    prisma.milestone.create = async ({ data }) => {
      const m = { id: "m3", status: "PENDING", ...data };
      milestoneState.push(m);
      return m;
    };
    await invokeHandler(createMilestone, {
      user: { id: "u-fac-owner", role: "FACULTY" },
      params: { projectId: "proj-1" },
      body: { weekNumber: 3, title: "Testing", weight: 100 },
    });
    // m1(50 approved) + m2(50 approved) + m3(100 pending) => 100/200 = 50%
    assert.equal(lastProgressUpdate, 50);

    prisma.milestone.findUnique = async () => milestoneState[2];
    prisma.milestone.delete = async () => {
      milestoneState = milestoneState.slice(0, 2);
    };
    await invokeHandler(deleteMilestone, {
      user: { id: "u-fac-owner", role: "FACULTY" },
      params: { id: "m3" },
    });
    assert.equal(lastProgressUpdate, 100);
  } finally {
    prisma.project.findFirst = origProjectFindFirst;
    prisma.project.findUnique = origProjectFindUnique;
    prisma.project.update = origProjectUpdate;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.mentor.findUnique = origMentorFind;
    prisma.milestone.findUnique = origMsFindUnique;
    prisma.milestone.findMany = origMsFindMany;
    prisma.milestone.create = origMsCreate;
    prisma.milestone.update = origMsUpdate;
    prisma.milestone.delete = origMsDelete;
  }
});

test("Safe Selectors: Domains, Analytics At-Risk, Faculty/Mentor updates & Milestones exclude secrets", async () => {
  const origDomainFind = prisma.domain.findMany;
  const origProjectFindMany = prisma.project.findMany;
  const origMsFindMany = prisma.milestone.findMany;
  const origProjectFindFirst = prisma.project.findFirst;
  const origFacFind = prisma.faculty.findUnique;
  const origMenFind = prisma.mentor.findUnique;

  try {
    let domainInclude = null;
    prisma.domain.findMany = async (args) => { domainInclude = args.include; return []; };
    await invokeHandler(getDomains, { user: { id: "u-admin", role: "ADMIN" } });
    assert.deepEqual(domainInclude.mentors.include.mentor.include.user.select, SAFE_USER_SELECT);

    let atRiskInclude = null;
    prisma.project.findMany = async (args) => { atRiskInclude = args.include; return []; };
    await invokeHandler(getAtRiskProjects, { user: { id: "u-admin", role: "ADMIN" } });
    assert.deepEqual(atRiskInclude.faculty.include.user.select, SAFE_USER_SELECT);
    assert.deepEqual(atRiskInclude.mentor.include.user.select, SAFE_USER_SELECT);
    assert.deepEqual(atRiskInclude.members.include.student.select, STUDENT_SUMMARY_SELECT);

    let msInclude = null;
    prisma.project.findFirst = async () => ({ id: "p1" });
    prisma.milestone.findMany = async (args) => { msInclude = args.include; return []; };
    await invokeHandler(getMilestones, { user: { id: "u-admin", role: "ADMIN" }, params: { projectId: "p1" } });
    assert.deepEqual(msInclude.faculty.include.user.select, SAFE_USER_SELECT);

    let facSelect = null;
    prisma.faculty.findUnique = async (args) => { facSelect = args.include; return null; };
    await invokeHandler(updateFaculty, { user: { id: "u-admin", role: "ADMIN" }, params: { id: "f1" }, body: {} });
    assert.deepEqual(facSelect.user.select, SAFE_USER_SELECT);

    let menReturnInclude = null;
    const origTx = prisma.$transaction;
    prisma.$transaction = async () => {};
    prisma.mentor.findUnique = async (args) => {
      if (args.include) menReturnInclude = args.include;
      return { id: "m1", userId: "u1", user: { id: "u1", name: "M" }, domains: [] };
    };
    await invokeHandler(updateMentor, { user: { id: "u-admin", role: "ADMIN" }, params: { id: "m1" }, body: {} });
    prisma.$transaction = origTx;
    assert.deepEqual(menReturnInclude.user.select, SAFE_USER_SELECT);
  } finally {
    prisma.domain.findMany = origDomainFind;
    prisma.project.findMany = origProjectFindMany;
    prisma.milestone.findMany = origMsFindMany;
    prisma.project.findFirst = origProjectFindFirst;
    prisma.faculty.findUnique = origFacFind;
    prisma.mentor.findUnique = origMenFind;
  }
});

test("Academic Workflow: Backend minProgress filtering before pagination & Admin student activate/deactivate", async () => {
  const origProjectFindMany = prisma.project.findMany;
  const origProjectCount = prisma.project.count;
  const origStudentFind = prisma.student.findUnique;
  const origStudentUpdate = prisma.student.update;
  const origActivityCreate = prisma.activityLog.create;

  try {
    let findWhere = null;
    let countWhere = null;
    prisma.project.findMany = async (args) => { findWhere = args.where; return []; };
    prisma.project.count = async (args) => { countWhere = args.where; return 0; };

    const listRes = await invokeHandler(getProjects, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { minProgress: "60", page: "2", limit: "10" },
    });
    assert.equal(listRes.res.statusCode, 200);
    assert.deepEqual(findWhere.progress, { gte: 60 });
    assert.deepEqual(countWhere.progress, { gte: 60 });

    // Student status activation / deactivation
    prisma.student.findUnique = async () => ({ id: "stu-1" });
    prisma.student.update = async ({ data }) => ({
      id: "stu-1",
      name: "Bob",
      isActive: data.isActive,
      passwordHash: "secret",
      activationToken: "tok",
    });
    prisma.activityLog.create = async () => ({});

    const deactRes = await invokeHandler(setStudentActive, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { id: "stu-1" },
      body: { isActive: false },
    });
    assert.equal(deactRes.res.statusCode, 200);
    assert.equal(deactRes.res.body.isActive, false);
    assert.equal(deactRes.res.body.passwordHash, undefined);
    assert.equal(deactRes.res.body.activationToken, undefined);

    const invalidRes = await invokeHandler(setStudentActive, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { id: "stu-1" },
      body: { isActive: "yes" },
    });
    assert.equal(invalidRes.res.statusCode, 400);
  } finally {
    prisma.project.findMany = origProjectFindMany;
    prisma.project.count = origProjectCount;
    prisma.student.findUnique = origStudentFind;
    prisma.student.update = origStudentUpdate;
    prisma.activityLog.create = origActivityCreate;
  }
});

test("Notification Reliability: Atomic concurrent claims, stale QUEUED recovery, backoff, consent/active checks & cancelled reminder blocking", async () => {
  const origSettingFind = prisma.systemSetting.findMany;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origDeliveryFindUnique = prisma.notificationDelivery.findUnique;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origDeliveryUpdateMany = prisma.notificationDelivery.updateMany;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origStuFind = prisma.student.findUnique;
  const origMeetingFind = prisma.meeting.findUnique;

  const store = new Map();

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.studentNotification.create = async ({ data }) => ({ id: "sn-1", ...data });

    prisma.notificationDelivery.findMany = async ({ where }) => {
      return [...store.values()].filter((r) => {
        if (where.status && r.status !== where.status) return false;
        if (where.updatedAt?.lte && new Date(r.updatedAt) > where.updatedAt.lte) return false;
        return true;
      });
    };
    prisma.notificationDelivery.findUnique = async ({ where }) => {
      if (where.dedupKey) return store.get(where.dedupKey) || null;
      for (const v of store.values()) if (v.id === where.id) return v;
      return null;
    };
    prisma.notificationDelivery.create = async ({ data }) => {
      if (store.has(data.dedupKey)) {
        const e = new Error("Unique constraint");
        e.code = "P2002";
        throw e;
      }
      const r = { id: `del-${store.size + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      store.set(data.dedupKey, r);
      return r;
    };
    prisma.notificationDelivery.update = async ({ where, data }) => {
      for (const [k, v] of store.entries()) {
        if (v.id === where.id || (where.dedupKey && v.dedupKey === where.dedupKey)) {
          const updated = { ...v, ...data, updatedAt: new Date() };
          store.set(k, updated);
          return updated;
        }
      }
      return null;
    };
    prisma.notificationDelivery.updateMany = async ({ where, data }) => {
      let count = 0;
      for (const [k, v] of store.entries()) {
        if (where.id && v.id !== where.id) continue;
        if (where.dedupKey && v.dedupKey !== where.dedupKey) continue;
        if (where.eventId && v.eventId !== where.eventId) continue;
        if (typeof where.status === "string" && v.status !== where.status) continue;
        if (where.status?.in && !where.status.in.includes(v.status)) continue;
        if (where.updatedAt?.lte && new Date(v.updatedAt) > where.updatedAt.lte) continue;
        store.set(k, { ...v, ...data, updatedAt: new Date() });
        count += 1;
      }
      return { count };
    };

    // 1. Atomic concurrent claim prevents duplicate dispatch
    const [rA, rB] = await Promise.all([
      channelService.dispatchMultiChannel({
        dedupKey: "atomic-test",
        channels: ["IN_APP"],
        recipient: { id: "stu-1", studentId: "stu-1", isStudent: true, isActive: true },
        title: "Notice",
        body: "Hello",
      }),
      channelService.dispatchMultiChannel({
        dedupKey: "atomic-test",
        channels: ["IN_APP"],
        recipient: { id: "stu-1", studentId: "stu-1", isStudent: true, isActive: true },
        title: "Notice",
        body: "Hello",
      }),
    ]);
    assert.ok((rA.IN_APP.status === "SENT" && rB.IN_APP.skipped) || (rB.IN_APP.status === "SENT" && rA.IN_APP.skipped));

    // 2. Recover stale QUEUED record
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    store.set("stale:EMAIL", {
      id: "del-stale",
      dedupKey: "stale:EMAIL",
      channel: "EMAIL",
      status: "QUEUED",
      attempts: 0,
      maxRetries: 3,
      updatedAt: oldTime,
    });
    const recRes = await channelService.recoverStaleQueuedDeliveries({ staleMinutes: 5 });
    assert.equal(recRes.recovered, 1);
    assert.equal(store.get("stale:EMAIL").status, "FAILED");
    assert.equal(store.get("stale:EMAIL").attempts, 1);

    // 3. Backoff active prevents retry
    store.set("backoff:EMAIL", {
      id: "del-backoff",
      dedupKey: "backoff:EMAIL",
      channel: "EMAIL",
      recipientId: "stu-1",
      recipientRole: "STUDENT",
      status: "FAILED",
      attempts: 1,
      maxRetries: 3,
      nextRetryAt: new Date(Date.now() + 60000),
      updatedAt: new Date(),
    });
    const backoffRes = await channelService.retryDelivery("del-backoff");
    assert.equal(backoffRes.backoffActive, true);
    assert.equal(backoffRes.skipped, true);

    // 4. Deactivated recipient account skipped cleanly during retry
    store.set("inactive:EMAIL", {
      id: "del-inactive",
      dedupKey: "inactive:EMAIL",
      channel: "EMAIL",
      recipientId: "stu-off",
      recipientRole: "STUDENT",
      status: "FAILED",
      attempts: 1,
      maxRetries: 3,
      nextRetryAt: new Date(Date.now() - 1000),
      updatedAt: new Date(),
    });
    prisma.student.findUnique = async () => ({ id: "stu-off", name: "Off", email: "off@test.edu", isActive: false, whatsappConsent: true });
    const inactRes = await channelService.retryDelivery("del-inactive");
    assert.equal(inactRes.inactiveRecipient, true);
    assert.equal(inactRes.delivery.status, "SKIPPED");

    // 5. Cancelled reminder cannot be resent even with force: true
    store.set("rem:EMAIL", {
      id: "del-cancel",
      dedupKey: "rem:EMAIL",
      channel: "EMAIL",
      eventId: "meet-99",
      notificationType: "MEETING_REMINDER",
      status: "FAILED",
      attempts: 0,
      maxRetries: 3,
      updatedAt: new Date(),
    });
    await channelService.cancelOutdatedReminders({ eventId: "meet-99", reason: "Meeting cancelled" });
    const forceCancelled = await channelService.retryDelivery("del-cancel", { force: true });
    assert.equal(forceCancelled.cancelled, true);
    assert.equal(forceCancelled.skipped, true);

    // 6. Rescheduled meeting detected dynamically if delivery stayed FAILED
    const oldMeetTs = 1700000000000;
    store.set(`meeting-reminder-24h-meet-100-${oldMeetTs}:EMAIL`, {
      id: "del-resched",
      dedupKey: `meeting-reminder-24h-meet-100-${oldMeetTs}:EMAIL`,
      channel: "EMAIL",
      eventId: "meet-100",
      notificationType: "MEETING_REMINDER",
      status: "FAILED",
      attempts: 0,
      maxRetries: 3,
      updatedAt: new Date(),
    });
    prisma.meeting.findUnique = async () => ({
      id: "meet-100",
      status: "RESCHEDULED",
      scheduledAt: new Date(oldMeetTs + 86400000),
    });
    const outdatedRes = await channelService.retryDelivery("del-resched");
    assert.equal(outdatedRes.cancelled, true);
    assert.equal(outdatedRes.delivery.status, "SKIPPED");

    // 7. Paid Cloud WhatsApp stays disabled by default
    assert.equal(env.whatsapp.mode, "manual");
    assert.equal(env.whatsapp.cloudEnabled, false);
  } finally {
    emailService._resetEmailStateForTest();
    prisma.systemSetting.findMany = origSettingFind;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.notificationDelivery.findUnique = origDeliveryFindUnique;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notificationDelivery.updateMany = origDeliveryUpdateMany;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.student.findUnique = origStuFind;
    prisma.meeting.findUnique = origMeetingFind;
  }
});

test("Complete 4-Role Lifecycle: Project creation through Final Review publication across ADMIN, FACULTY, MENTOR & STUDENT", async () => {
  const origTx = prisma.$transaction;
  const origSubjectFind = prisma.subject.findUnique;
  const origFacultyFind = prisma.faculty.findUnique;
  const origMentorFind = prisma.mentor.findUnique;
  const origStudentFind = prisma.student.findUnique;
  const origProjectFindFirst = prisma.project.findFirst;
  const origProjectFindUnique = prisma.project.findUnique;
  const origProjectUpdate = prisma.project.update;
  const origWpFindUnique = prisma.weeklyProgress.findUnique;
  const origWpCreate = prisma.weeklyProgress.create;
  const origReviewCreate = prisma.progressReview.create;
  const origMsFindMany = prisma.milestone.findMany;
  const origEvalFind = prisma.evaluation.findUnique;
  const origEvalCriteria = prisma.evaluationCriteria.findMany;
  const origEvalUpsert = prisma.evaluation.upsert;
  const origActivityCreate = prisma.activityLog.create;
  const origStuActivityCreate = prisma.studentActivityLog.create;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origNotifCreate = prisma.notification.create;
  const origSettingFind = prisma.systemSetting.findMany;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpdate = prisma.notificationDelivery.update;

  const projectState = {
    id: "proj-e2e",
    title: "E2E Smart System",
    status: "DRAFT",
    currentWeek: 0,
    progress: 0,
    subjectId: "sub-1",
    facultyId: "fac-1",
    mentorId: null,
    subject: {
      durationWeeks: 8,
      milestoneTemplates: [{ weekNumber: 1, title: "Kickoff", description: "Setup", weight: 100, isRequired: true }],
    },
    members: [{ studentId: "stu-1", isLead: true, student: { id: "stu-1", name: "Alice", email: "a@test.edu", isActive: true } }],
    faculty: { id: "fac-1", userId: "u-fac", mobile: "9000000001", user: { id: "u-fac", name: "Dr. F", email: "f@test.edu", isActive: true } },
    mentor: { id: "men-1", userId: "u-men", mobile: "9000000002", user: { id: "u-men", name: "Mr. M", email: "m@test.edu", isActive: true } },
    idea: { id: "idea-1", status: "PENDING" },
    milestones: [],
    weeklyProgress: [],
  };

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.create = async ({ data }) => ({ id: "d-e2e", ...data });
    prisma.notificationDelivery.update = async ({ data }) => data;
    prisma.studentNotification.create = async ({ data }) => ({ id: "sn-e2e", ...data });
    prisma.notification.create = async ({ data }) => ({ id: "n-e2e", ...data });
    prisma.activityLog.create = async () => ({});
    prisma.studentActivityLog.create = async () => ({});

    // Step 1: STUDENT creates project
    prisma.subject.findUnique = async () => ({ id: "sub-1", faculty: [{ facultyId: "fac-1" }] });
    prisma.$transaction = async (fn) => {
      if (typeof fn !== "function") return [];
      return fn({
        project: {
          create: async ({ data }) => ({ ...projectState, ...data }),
          update: async ({ data }) => { Object.assign(projectState, data); return projectState; },
        },
        student: { findUnique: async () => ({ id: "stu-1" }) },
        projectMember: { createMany: async () => ({ count: 1 }) },
        projectIdea: { upsert: async ({ create }) => ({ id: "idea-1", ...create }), update: async ({ data }) => Object.assign(projectState.idea, data) },
        ideaReview: { create: async ({ data }) => ({ id: "ir-1", ...data }) },
        evaluation: {
          upsert: async ({ create }) => ({ id: "eval-final", ...create }),
          findUnique: async () => ({
            id: "eval-final",
            projectId: "proj-e2e",
            reviewType: "FINAL_REVIEW",
            isPublished: true,
            studentEvaluations: [{ id: "se-1", studentId: "stu-1", feedback: "Great work" }],
          }),
        },
        evaluationMark: { deleteMany: async () => {}, createMany: async () => {} },
        studentEvaluation: { upsert: async ({ create }) => ({ id: "se-1", ...create }) },
        studentEvaluationMark: { deleteMany: async () => {}, createMany: async () => {} },
      });
    };

    const createRes = await invokeHandler(createProject, {
      user: { id: "stu-1", role: "STUDENT" },
      body: { title: "E2E Smart System", subjectId: "sub-1", academicYearId: "ay-1" },
    });
    assert.equal(createRes.res.statusCode, 201);

    // Step 2: STUDENT submits idea -> FACULTY approves -> MENTOR assigned
    prisma.project.findFirst = async () => projectState;
    prisma.project.findUnique = async () => projectState;
    prisma.faculty.findUnique = async () => ({ id: "fac-1" });
    prisma.mentor.findUnique = async () => projectState.mentor;
    prisma.project.update = async ({ data }) => { Object.assign(projectState, data); return projectState; };

    const ideaRes = await invokeHandler(submitProjectIdea, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-e2e" },
      body: { problemStatement: "Problem", abstract: "Abstract", methodology: "Agile" },
    });
    assert.equal(ideaRes.res.statusCode, 200);

    const approveIdeaRes = await invokeHandler(reviewProjectIdea, {
      user: { id: "u-fac", role: "FACULTY" },
      params: { projectId: "proj-e2e" },
      body: { status: "APPROVED", comments: "Good" },
    });
    assert.equal(approveIdeaRes.res.statusCode, 200);
    assert.equal(projectState.status, "APPROVED");

    const assignRes = await invokeHandler(assignMentor, {
      user: { id: "u-fac", role: "FACULTY" },
      params: { projectId: "proj-e2e" },
      body: { mentorId: "men-1" },
    });
    assert.equal(assignRes.res.statusCode, 200);
    assert.equal(projectState.status, "MENTOR_ASSIGNED");

    // Step 3: STUDENT submits Week 1 progress -> MENTOR approves -> FACULTY verifies
    prisma.student.findUnique = async () => projectState.members[0].student;
    prisma.weeklyProgress.findUnique = async () => null;
    prisma.weeklyProgress.create = async ({ data }) => {
      const wp = { id: "wp-e2e", ...data, reviews: [] };
      projectState.weeklyProgress.push(wp);
      return wp;
    };
    const submitWpRes = await invokeHandler(submitWeeklyProgress, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-e2e" },
      body: { weekNumber: 1, taskTitle: "Init", description: "Setup", completedWork: "Repo ready" },
    });
    assert.equal(submitWpRes.res.statusCode, 201);

    prisma.weeklyProgress.findUnique = async () => ({
      ...projectState.weeklyProgress[0],
      project: projectState,
    });
    prisma.progressReview.create = async ({ data }) => {
      const rev = { id: `pr-${Math.random()}`, ...data };
      projectState.weeklyProgress[0].reviews.push(rev);
      return rev;
    };
    await invokeHandler(reviewProgress, {
      user: { id: "u-men", role: "MENTOR" },
      params: { progressId: "wp-e2e" },
      body: { status: "APPROVED", feedback: "Good start" },
    });
    await invokeHandler(reviewProgress, {
      user: { id: "u-fac", role: "FACULTY" },
      params: { progressId: "wp-e2e" },
      body: { status: "APPROVED", feedback: "Verified" },
    });
    assert.ok(projectState.progress > 0);

    // Step 4: ADMIN publishes FINAL_REVIEW evaluation -> project COMPLETED
    prisma.evaluation.findUnique = async () => null;
    prisma.evaluationCriteria.findMany = async () => [{ id: "c1", scope: "TEAM", maxMarks: 50, reviewType: "FINAL_REVIEW" }];
    prisma.evaluation.upsert = async ({ create }) => ({ id: "eval-final", ...create });
    const evalRes = await invokeHandler(submitEvaluation, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { projectId: "proj-e2e" },
      body: {
        reviewType: "FINAL_REVIEW",
        publish: true,
        marks: [{ criteriaId: "c1", marksAwarded: 45 }],
        studentEvaluations: [],
      },
    });
    assert.equal(evalRes.err, null);
    assert.equal(evalRes.res.statusCode, 200);
    assert.equal(projectState.status, "COMPLETED");
  } finally {
    prisma.$transaction = origTx;
    prisma.subject.findUnique = origSubjectFind;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.mentor.findUnique = origMentorFind;
    prisma.student.findUnique = origStudentFind;
    prisma.project.findFirst = origProjectFindFirst;
    prisma.project.findUnique = origProjectFindUnique;
    prisma.project.update = origProjectUpdate;
    prisma.weeklyProgress.findUnique = origWpFindUnique;
    prisma.weeklyProgress.create = origWpCreate;
    prisma.progressReview.create = origReviewCreate;
    prisma.milestone.findMany = origMsFindMany;
    prisma.evaluation.findUnique = origEvalFind;
    prisma.evaluationCriteria.findMany = origEvalCriteria;
    prisma.evaluation.upsert = origEvalUpsert;
    prisma.activityLog.create = origActivityCreate;
    prisma.studentActivityLog.create = origStuActivityCreate;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.notification.create = origNotifCreate;
    prisma.systemSetting.findMany = origSettingFind;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.update = origDeliveryUpdate;
  }
});
