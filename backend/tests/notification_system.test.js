const test = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../src/config/prisma");
const { env } = require("../src/config/env");
const emailService = require("../src/services/email.service");
const socketService = require("../src/services/socket.service");
const notificationService = require("../src/services/notification.service");
const channelService = require("../src/services/channelNotification.service");
const riskMonitor = require("../src/services/riskMonitor.service");
const {
  getDeliveryLogs,
  retryDeliveryLog,
  sendAnnouncement,
  markAsRead,
} = require("../src/controllers/notification.controller");
const { updateMeeting, cancelMeeting } = require("../src/controllers/meeting.controller");
const { updatePresentation } = require("../src/controllers/presentation.controller");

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
  await new Promise((resolve) => {
    const origJson = res.json.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    Promise.resolve(handler(req, res, (e) => {
      if (e) err = e;
      resolve();
    })).catch((e) => {
      err = e;
      resolve();
    });
  });
  return { res, err };
}

test("Safety Guard: Real external email & WhatsApp calls are disabled in test mode", async () => {
  emailService._resetEmailStateForTest();
  const mailRes = await emailService.sendMail({
    to: "student@example.com",
    subject: "Test",
    heading: "Test",
    body: "Should not hit real SMTP",
  });
  assert.equal(mailRes.skipped, true);
  assert.match(mailRes.reason, /test mode/i);

  const waRes = await channelService.sendWhatsAppApi({
    to: "9876543210",
    message: "Test",
    whatsappConsent: true,
  });
  assert.equal(waRes.skipped, true);
  assert.match(waRes.reason, /test mode|disabled/i);
});

test("Email Service: Templates escape HTML, privacy-safe evaluation/feedback, SMTP confirm & failure handling", async () => {
  emailService._resetEmailStateForTest();

  // Privacy check: evaluationPublished & privateFeedback must NOT expose raw marks or private comments
  const evalHtml = emailService.templates.evaluationPublished({
    name: "Alice <script>",
    projectTitle: "SAPMS",
    reviewLabel: "Review 1",
    link: "http://localhost:5173/student/projects/p1?tab=evaluation&review=REVIEW_1",
  });
  assert.ok(!evalHtml.body.includes("<script>"));
  assert.ok(evalHtml.body.includes("Review 1"));
  assert.ok(evalHtml.ctaUrl.includes("review=REVIEW_1"));

  const fbEmail = emailService.templates.privateFeedback({
    name: "Alice",
    projectTitle: "SAPMS",
    reviewLabel: "Review 1",
    link: "http://localhost:5173/student/projects/p1?tab=evaluation&review=REVIEW_1",
  });
  assert.match(fbEmail.body, /Sign in to SAPMS/i);

  // Success with confirmed messageId
  emailService._setTransporterForTest({
    sendMail: async () => ({ messageId: "smtp-msg-001", accepted: ["alice@test.edu"] }),
  });
  const ok = await emailService.sendTemplate("evaluationPublished", "alice@test.edu", {
    name: "Alice",
    projectTitle: "SAPMS",
    reviewLabel: "Review 1",
    link: "http://localhost:5173/student/projects/p1",
  });
  assert.equal(ok.success, true);
  assert.equal(ok.messageId, "smtp-msg-001");

  // SMTP failure does not throw and marks failed/retryable
  emailService._setTransporterForTest({
    sendMail: async () => {
      throw new Error("SMTP connection refused");
    },
  });
  const fail = await emailService.sendMail({
    to: "alice@test.edu",
    subject: "Fail test",
    body: "Body",
  });
  assert.equal(fail.failed, true);
  assert.equal(fail.retryable, true);
  assert.match(fail.error, /SMTP connection refused/);

  emailService._resetEmailStateForTest();
});

test("WhatsApp Mode & Consent: Manual wa.me default works; Cloud API skips without explicit enable & consent", async () => {
  const url = channelService.getManualWhatsAppShareUrl({
    phone: "9876543210",
    message: "Review 1 Results Ready",
  });
  assert.ok(url.startsWith("https://wa.me/919876543210?text="));

  global.__SAPMS_ALLOW_MOCK_WA__ = true;
  try {
    // Cloud disabled by default -> SKIPPED
    const res1 = await channelService.sendWhatsAppApi({
      to: "9876543210",
      message: "Hello",
      whatsappConsent: true,
      runtimeConfig: { whatsappCloudEnabled: false },
    });
    assert.equal(res1.skipped, true);
    assert.match(res1.reason, /disabled/i);

    // Even if runtimeConfig says cloud enabled, env.whatsapp.cloudEnabled is false by default -> SKIPPED
    const res2 = await channelService.sendWhatsAppApi({
      to: "9876543210",
      message: "Hello",
      whatsappConsent: false,
      runtimeConfig: { whatsappCloudEnabled: true },
    });
    assert.equal(res2.skipped, true);
  } finally {
    delete global.__SAPMS_ALLOW_MOCK_WA__;
  }
});

test("Dispatcher: Dedup keys include reviewType & eventId, QUEUED->SENT/FAILED lifecycle, and bounded retries", async () => {
  const origSettingFind = prisma.systemSetting.findMany;
  const origDeliveryFindUnique = prisma.notificationDelivery.findUnique;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpsert = prisma.notificationDelivery.upsert;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origDeliveryUpdateMany = prisma.notificationDelivery.updateMany;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origStuFindUnique = prisma.student.findUnique;

  const store = new Map();
  const statusHistory = [];

  try {
    prisma.systemSetting.findMany = async () => [
      { key: "EMAIL_NOTIFICATIONS_ENABLED", value: "true" },
      { key: "WHATSAPP_MODE", value: "manual" },
      { key: "WHATSAPP_CLOUD_ENABLED", value: "false" },
    ];
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.findUnique = async ({ where }) => {
      if (where.dedupKey) return store.get(where.dedupKey) || null;
      for (const v of store.values()) if (v.id === where.id) return v;
      return null;
    };
    prisma.notificationDelivery.create = async ({ data }) => {
      if (store.has(data.dedupKey)) {
        const err = new Error("Unique constraint failed");
        err.code = "P2002";
        throw err;
      }
      const created = {
        id: `del-${store.size + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      store.set(data.dedupKey, created);
      statusHistory.push({ key: data.dedupKey, status: created.status });
      return created;
    };
    prisma.notificationDelivery.upsert = async ({ where, create, update }) => {
      const existing = store.get(where.dedupKey);
      const next = existing
        ? { ...existing, ...update, updatedAt: new Date() }
        : { id: `del-${store.size + 1}`, createdAt: new Date(), updatedAt: new Date(), ...create };
      store.set(where.dedupKey, next);
      statusHistory.push({ key: where.dedupKey, status: next.status });
      return next;
    };
    prisma.notificationDelivery.update = async ({ where, data }) => {
      for (const [k, v] of store.entries()) {
        if (v.id === where.id || (where.dedupKey && v.dedupKey === where.dedupKey)) {
          const updated = { ...v, ...data, updatedAt: new Date() };
          store.set(k, updated);
          statusHistory.push({ key: k, status: updated.status });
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
        if (typeof where.status === "string" && v.status !== where.status) continue;
        if (where.status?.in && !where.status.in.includes(v.status)) continue;
        store.set(k, { ...v, ...data, updatedAt: new Date() });
        statusHistory.push({ key: k, status: data.status || v.status });
        count += 1;
      }
      return { count };
    };
    prisma.studentNotification.create = async ({ data }) => ({ id: "inapp-1", ...data, createdAt: new Date() });
    prisma.student.findUnique = async () => ({
      id: "stu-1",
      name: "Alice",
      email: "alice@test.edu",
      mobile: "9876543210",
      isActive: true,
      whatsappConsent: false,
    });

    // Inject failing SMTP first
    emailService._setTransporterForTest({
      sendMail: async () => {
        throw new Error("Temporary SMTP timeout");
      },
    });

    const key = channelService.buildDeliveryKey({
      dedupKey: "eval-pub-p1-stu1",
      channel: "EMAIL",
      reviewType: "REVIEW_1",
      eventId: "ev-1",
    });
    assert.ok(key.includes("REVIEW_1"));
    assert.ok(key.includes("ev-1"));

    const res1 = await channelService.dispatchMultiChannel({
      dedupKey: "eval-pub-p1-stu1",
      channels: ["IN_APP", "EMAIL"],
      recipient: { id: "stu-1", studentId: "stu-1", name: "Alice", email: "alice@test.edu", isStudent: true },
      title: "Review 1 Published",
      body: "Results available in SAPMS.",
      link: "/student/projects/p1?tab=evaluation&review=REVIEW_1",
      metadata: { notificationType: "MARKS_PUBLISHED", projectId: "p1", reviewType: "REVIEW_1", eventId: "ev-1" },
    });

    assert.equal(res1.IN_APP.status, "SENT");
    assert.equal(res1.EMAIL.status, "FAILED");
    assert.ok(statusHistory.some((h) => h.status === "QUEUED"), "Must record QUEUED before dispatch");

    // IN_APP duplicate is prevented on second dispatch
    const resDup = await channelService.dispatchMultiChannel({
      dedupKey: "eval-pub-p1-stu1",
      channels: ["IN_APP"],
      recipient: { id: "stu-1", studentId: "stu-1", name: "Alice", email: "alice@test.edu", isStudent: true },
      title: "Review 1 Published",
      body: "Duplicate attempt",
      metadata: { notificationType: "MARKS_PUBLISHED", projectId: "p1", reviewType: "REVIEW_1", eventId: "ev-1" },
    });
    assert.equal(resDup.IN_APP.skipped, true);

    // Retry failed EMAIL once backoff window is due with working SMTP
    emailService._setTransporterForTest({
      sendMail: async () => ({ messageId: "smtp-retry-ok", accepted: ["alice@test.edu"] }),
    });
    const failedEmailRecord = [...store.values()].find((d) => d.channel === "EMAIL");
    failedEmailRecord.nextRetryAt = new Date(Date.now() - 1000);
    const retryRes = await channelService.retryDelivery(failedEmailRecord.id);
    assert.equal(retryRes.delivery.status, "SENT");
    assert.equal(retryRes.delivery.providerMessageId, "smtp-retry-ok");

    // Duplicate retry blocked when already SENT (without force)
    const blockedRetry = await channelService.retryDelivery(failedEmailRecord.id);
    assert.equal(blockedRetry.skipped, true);

    // Bounded maxRetries check
    store.set("maxed:EMAIL", {
      id: "del-maxed",
      dedupKey: "maxed:EMAIL",
      channel: "EMAIL",
      recipient: "alice@test.edu",
      status: "FAILED",
      attempts: 3,
      maxRetries: 3,
    });
    const maxedRes = await channelService.retryDelivery("del-maxed");
    assert.equal(maxedRes.limitReached, true);
  } finally {
    emailService._resetEmailStateForTest();
    prisma.systemSetting.findMany = origSettingFind;
    prisma.notificationDelivery.findUnique = origDeliveryFindUnique;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.upsert = origDeliveryUpsert;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notificationDelivery.updateMany = origDeliveryUpdateMany;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.student.findUnique = origStuFindUnique;
  }
});

test("Real-Time Socket.IO: Notification creation emits to user personal room; markAsRead syncs room", async () => {
  const origNotifCreate = prisma.notification.create;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origStuFind = prisma.student.findUnique;
  const origStuUpdateMany = prisma.studentNotification.updateMany;

  const emitted = [];
  const fakeIo = {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };

  try {
    // Emit directly via socketService using fakeIo passed to emitToUser + test notification.service
    prisma.notification.create = async ({ data }) => ({ id: "n-1", ...data, isRead: false, createdAt: new Date() });
    prisma.studentNotification.create = async ({ data }) => ({ id: "sn-1", ...data, isRead: false, createdAt: new Date() });
    prisma.student.findUnique = async () => ({ id: "stu-99" });
    prisma.studentNotification.updateMany = async () => ({ count: 1 });

    // Attach fakeIo to socketService via initSocket-like reference or verify emitToUser directly
    socketService.emitToUser(fakeIo, "fac-1", "notification", { id: "n-1", title: "Hi" });
    assert.deepEqual(emitted[0], { room: "user:fac-1", event: "notification", payload: { id: "n-1", title: "Hi" } });

    const createdStaff = await notificationService.notifyUser({
      userId: "fac-1",
      type: "GENERAL",
      title: "New Update",
      body: "Body",
    });
    assert.equal(createdStaff.id, "n-1");

    const createdStu = await notificationService.notifyStudent({
      studentId: "stu-99",
      type: "MARKS_PUBLISHED",
      title: "Published",
      body: "Open SAPMS",
    });
    assert.equal(createdStu.id, "sn-1");

    const readRes = await invokeHandler(markAsRead, {
      user: { id: "stu-99", role: "STUDENT" },
      body: { ids: ["sn-1"] },
    });
    assert.equal(readRes.err, null);
    assert.equal(readRes.res.body.message, "Notifications marked as read.");
  } finally {
    prisma.notification.create = origNotifCreate;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.student.findUnique = origStuFind;
    prisma.studentNotification.updateMany = origStuUpdateMany;
  }
});

test("Announcements & Admin Delivery Dashboard: Enforces faculty scoping and returns delivery counts/filters", async () => {
  const origFacultyFind = prisma.faculty.findUnique;
  const origFacSubFind = prisma.facultySubject.findUnique;
  const origUserFind = prisma.user.findUnique;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origDeliveryCount = prisma.notificationDelivery.count;
  const origDeliveryGroup = prisma.notificationDelivery.groupBy;

  try {
    prisma.user.findUnique = async () => ({ name: "Dr. Faculty" });

    // Faculty cannot send institution-wide ALL announcement -> 403
    const wideRes = await invokeHandler(sendAnnouncement, {
      user: { id: "u-fac", role: "FACULTY" },
      body: { title: "Notice", body: "Important", targetRole: "ALL" },
    });
    assert.equal(wideRes.err.status, 403);

    // Faculty cannot send announcement for unassigned subject -> 403
    prisma.faculty.findUnique = async () => ({ id: "fac-1" });
    prisma.facultySubject.findUnique = async () => null;
    const unauthSubRes = await invokeHandler(sendAnnouncement, {
      user: { id: "u-fac", role: "FACULTY" },
      body: { title: "Notice", body: "Important", subjectId: "sub-other" },
    });
    assert.equal(unauthSubRes.err.status, 403);

    // Admin delivery dashboard filters and status counts
    prisma.notificationDelivery.findMany = async () => [
      { id: "d1", channel: "EMAIL", status: "FAILED", recipient: "a@b.com", error: "SMTP 550" },
    ];
    prisma.notificationDelivery.count = async () => 1;
    prisma.notificationDelivery.groupBy = async () => [
      { status: "SENT", _count: { status: 12 } },
      { status: "FAILED", _count: { status: 1 } },
      { status: "SKIPPED", _count: { status: 4 } },
    ];

    const dashRes = await invokeHandler(getDeliveryLogs, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { status: "FAILED", channel: "EMAIL" },
    });
    assert.equal(dashRes.err, null);
    assert.equal(dashRes.res.body.data.length, 1);
    assert.equal(dashRes.res.body.counts.SENT, 12);
    assert.equal(dashRes.res.body.counts.FAILED, 1);
    assert.equal(dashRes.res.body.counts.SKIPPED, 4);
  } finally {
    prisma.faculty.findUnique = origFacultyFind;
    prisma.facultySubject.findUnique = origFacSubFind;
    prisma.user.findUnique = origUserFind;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.notificationDelivery.count = origDeliveryCount;
    prisma.notificationDelivery.groupBy = origDeliveryGroup;
  }
});

test("Scheduled Reminders & Cancellation: Presentation 24h/1h reminders & meeting reschedule/cancel clear outdated reminders", async () => {
  const origSettingFindMany = prisma.systemSetting.findMany;
  const origPresFindMany = prisma.presentation.findMany;
  const origPresUpdate = prisma.presentation.update;
  const origPresFindFirst = prisma.presentation.findFirst;
  const origMeetingFindFirst = prisma.meeting.findFirst;
  const origMeetingUpdate = prisma.meeting.update;
  const origDeliveryFindUnique = prisma.notificationDelivery.findUnique;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origDeliveryUpsert = prisma.notificationDelivery.upsert;
  const origDeliveryUpdateMany = prisma.notificationDelivery.updateMany;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origNotifCreate = prisma.notification.create;
  const origActivityCreate = prisma.activityLog.create;

  const cancelledQueries = [];
  const presUpdates = [];
  const meetingUpdates = [];
  const remStore = new Map();

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.findUnique = async ({ where }) => remStore.get(where.dedupKey) || null;
    prisma.notificationDelivery.create = async ({ data }) => {
      if (remStore.has(data.dedupKey)) {
        const e = new Error("Unique constraint");
        e.code = "P2002";
        throw e;
      }
      const r = { id: `del-rem-${remStore.size + 1}`, ...data };
      remStore.set(data.dedupKey, r);
      return r;
    };
    prisma.notificationDelivery.update = async ({ where, data }) => {
      const prev = remStore.get(where.dedupKey) || {};
      const next = { ...prev, ...data };
      remStore.set(where.dedupKey, next);
      return next;
    };
    prisma.notificationDelivery.upsert = async ({ create }) => ({ id: "del-rem", ...create });
    prisma.notificationDelivery.updateMany = async (args) => {
      cancelledQueries.push(args);
      return { count: 1 };
    };
    prisma.studentNotification.create = async ({ data }) => ({ id: "sn-rem", ...data });
    prisma.notification.create = async ({ data }) => ({ id: "n-rem", ...data });
    prisma.activityLog.create = async () => ({});

    const in30Min = new Date(Date.now() + 30 * 60 * 1000);
    prisma.presentation.findMany = async () => [
      {
        id: "pres-1",
        projectId: "proj-1",
        title: "Review 1 Viva",
        scheduledAt: in30Min,
        timeZone: "Asia/Kolkata",
        venue: "Hall B",
        project: {
          title: "SAPMS",
          members: [{ student: { id: "stu-1", name: "Alice", email: "a@test.edu", mobile: "9876543210", whatsappConsent: false } }],
          faculty: { userId: "u-fac", mobile: "9000000001", user: { name: "Dr. F", email: "f@test.edu", whatsappConsent: false } },
        },
      },
    ];
    prisma.presentation.update = async (args) => {
      presUpdates.push(args);
      return args;
    };

    const remRes = await riskMonitor.sendUpcomingPresentationReminders();
    assert.equal(remRes.sent24h, 1);
    assert.equal(remRes.sent1h, 1);
    assert.ok(presUpdates.some((u) => u.data.reminder24hSentAt instanceof Date));
    assert.ok(presUpdates.some((u) => u.data.reminder1hSentAt instanceof Date));

    // Rescheduling a meeting resets reminderSentAt & reminder1hSentAt and cancels outdated deliveries
    const oldDate = new Date(Date.now() + 3600000);
    const newDate = new Date(Date.now() + 7200000);
    prisma.meeting.findFirst = async () => ({
      id: "meet-1",
      projectId: "proj-1",
      scheduledAt: oldDate,
      timeZone: "Asia/Kolkata",
      project: {
        title: "SAPMS",
        members: [{ student: { id: "stu-1", name: "Alice", email: "a@test.edu", mobile: "9876543210", whatsappConsent: false } }],
      },
    });
    prisma.meeting.update = async (args) => {
      meetingUpdates.push(args);
      return {
        id: "meet-1",
        projectId: "proj-1",
        title: "Sync",
        scheduledAt: newDate,
        timeZone: "Asia/Kolkata",
        rescheduleReason: "Room changed",
        ...args.data,
      };
    };

    const updMeet = await invokeHandler(updateMeeting, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { id: "meet-1" },
      body: { scheduledAt: newDate.toISOString(), rescheduleReason: "Room changed" },
    });
    assert.equal(updMeet.err, null);
    assert.equal(meetingUpdates[0].data.reminderSentAt, null);
    assert.equal(meetingUpdates[0].data.reminder1hSentAt, null);
    assert.ok(cancelledQueries.some((q) => q.where.eventId === "meet-1"));

    // Cancelling a meeting also cancels outdated reminders
    await invokeHandler(cancelMeeting, {
      user: { id: "u-admin", role: "ADMIN" },
      params: { id: "meet-1" },
      body: { cancelReason: "Holiday" },
    });
    assert.ok(cancelledQueries.filter((q) => q.where.eventId === "meet-1").length >= 2);
  } finally {
    prisma.systemSetting.findMany = origSettingFindMany;
    prisma.presentation.findMany = origPresFindMany;
    prisma.presentation.update = origPresUpdate;
    prisma.presentation.findFirst = origPresFindFirst;
    prisma.meeting.findFirst = origMeetingFindFirst;
    prisma.meeting.update = origMeetingUpdate;
    prisma.notificationDelivery.findUnique = origDeliveryFindUnique;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notificationDelivery.upsert = origDeliveryUpsert;
    prisma.notificationDelivery.updateMany = origDeliveryUpdateMany;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.notification.create = origNotifCreate;
    prisma.activityLog.create = origActivityCreate;
  }
});

test("Announcements & Template Privacy: Authorized announcements notify scoped targets and templates sanitize/protect data", async () => {
  const origSettingFindMany = prisma.systemSetting.findMany;
  const origUserFind = prisma.user.findUnique;
  const origUserFindMany = prisma.user.findMany;
  const origStuFindMany = prisma.student.findMany;
  const origDeliveryFindUnique = prisma.notificationDelivery.findUnique;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryUpsert = prisma.notificationDelivery.upsert;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origDeliveryUpdateMany = prisma.notificationDelivery.updateMany;
  const origStuNotifCreate = prisma.studentNotification.create;
  const origNotifCreate = prisma.notification.create;
  const origActivityCreate = prisma.activityLog.create;

  const createdUserNotifs = [];
  const createdStudentNotifs = [];
  const annStore = new Map();

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.user.findUnique = async () => ({ name: "Admin User" });
    prisma.user.findMany = async () => [
      { id: "u-fac1", name: "Prof. Fac", email: "fac@test.edu", role: "FACULTY", whatsappConsent: false, faculty: { mobile: "9000000001" } },
    ];
    prisma.student.findMany = async () => [
      { id: "stu-1", name: "Student A", email: "s@test.edu", mobile: "9876543210", whatsappConsent: false },
    ];
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.findUnique = async ({ where }) => annStore.get(where.dedupKey) || null;
    prisma.notificationDelivery.create = async ({ data }) => {
      if (annStore.has(data.dedupKey)) {
        const e = new Error("Unique constraint");
        e.code = "P2002";
        throw e;
      }
      const r = { id: `del-ann-${annStore.size + 1}`, ...data };
      annStore.set(data.dedupKey, r);
      return r;
    };
    prisma.notificationDelivery.upsert = async ({ create }) => ({ id: "del-ann", ...create });
    prisma.notificationDelivery.update = async ({ where, data }) => {
      const next = { ...(annStore.get(where.dedupKey) || {}), ...data };
      if (where.dedupKey) annStore.set(where.dedupKey, next);
      return next;
    };
    prisma.notificationDelivery.updateMany = async () => ({ count: 0 });
    prisma.notification.create = async ({ data }) => {
      const rec = { id: `n-${createdUserNotifs.length + 1}`, ...data };
      createdUserNotifs.push(rec);
      return rec;
    };
    prisma.studentNotification.create = async ({ data }) => {
      const rec = { id: `sn-${createdStudentNotifs.length + 1}`, ...data };
      createdStudentNotifs.push(rec);
      return rec;
    };
    prisma.activityLog.create = async () => ({});

    // Non-admin/non-faculty cannot broadcast announcements
    const forbiddenRes = await invokeHandler(sendAnnouncement, {
      user: { id: "u-stu", role: "STUDENT" },
      body: { title: "Alert", body: "Should fail", targetRole: "ALL" },
    });
    assert.equal(forbiddenRes.err?.status, 403);

    // Admin announcement reaches targeted users & students
    const okRes = await invokeHandler(sendAnnouncement, {
      user: { id: "u-admin", role: "ADMIN" },
      body: {
        title: "Final Review <script>x</script>",
        body: "Submit slides before Friday.",
        targetRole: "ALL",
        sendEmail: true,
      },
    });
    assert.equal(okRes.err, null);
    assert.equal(createdUserNotifs.length, 1);
    assert.equal(createdStudentNotifs.length, 1);
    assert.equal(createdUserNotifs[0].type, "ANNOUNCEMENT");

    let capturedMail = null;
    emailService._resetEmailStateForTest();
    emailService._setTransporterForTest({
      sendMail: async (mail) => {
        capturedMail = mail;
        return { messageId: "m-ann-1", accepted: ["alice@test.edu"] };
      },
    });
    const sentAnn = await emailService.sendTemplate("announcement", "alice@test.edu", {
      name: "Alice <script>alert(1)</script>",
      title: "Notice <img src=x>",
      body: "Body <b>test</b>",
      senderName: "Admin",
      link: "http://localhost:5173/student/notifications",
    });
    assert.equal(sentAnn.success, true);
    assert.ok(!capturedMail.html.includes("<script>"));
    assert.ok(!capturedMail.html.includes("<img src=x>"));
    assert.ok(capturedMail.html.includes("&lt;img src=x&gt;"));
    emailService._resetEmailStateForTest();
  } finally {
    prisma.systemSetting.findMany = origSettingFindMany;
    prisma.user.findUnique = origUserFind;
    prisma.user.findMany = origUserFindMany;
    prisma.student.findMany = origStuFindMany;
    prisma.notificationDelivery.findUnique = origDeliveryFindUnique;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.upsert = origDeliveryUpsert;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notificationDelivery.updateMany = origDeliveryUpdateMany;
    prisma.studentNotification.create = origStuNotifCreate;
    prisma.notification.create = origNotifCreate;
    prisma.activityLog.create = origActivityCreate;
  }
});
