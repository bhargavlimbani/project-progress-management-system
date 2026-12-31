const test = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../src/config/prisma");
const { authorize } = require("../src/middleware/auth.middleware");
const {
  getAttendance,
  getDailySheet,
  recordAttendance,
  getAttendanceSummary,
  getProjectEvents,
  getProjectAttendanceSheet,
  recordProjectAttendance,
  getMyAttendance,
  getAttendanceReport,
  exportAttendanceReport,
} = require("../src/controllers/attendance.controller");
const { submitProjectIdea } = require("../src/controllers/project.controller");
const {
  parseIstDateWindow,
  formatIstDateKey,
  formatIstDateTime,
  computeAttendanceStats,
} = require("../src/utils/attendanceUtils");

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(p) {
      this.body = p;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
  };
}

async function invokeHandler(handler, req) {
  const res = createMockRes();
  let err = null;
  await new Promise((resolve) => {
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    res.send = (b) => {
      origSend(b);
      resolve();
      return res;
    };
    Promise.resolve(
      handler(req, res, (e) => {
        if (e) err = e;
        resolve();
      })
    ).catch((e) => {
      err = e;
      resolve();
    });
  });
  return { res, err };
}

test("Dates & Percentage Engine: Asia/Kolkata window and Leave/NOT_MARKED calculations", () => {
  const win = parseIstDateWindow("2026-12-18");
  assert.ok(win);
  assert.equal(win.ymd, "2026-12-18");
  // 2026-12-18 00:00 IST == 2026-12-17T18:30:00.000Z
  assert.equal(win.dayStart.toISOString(), "2026-12-17T18:30:00.000Z");
  assert.equal(formatIstDateKey(win.dayStart), "2026-12-18");
  assert.match(formatIstDateTime(new Date("2026-12-18T10:00:00+05:30")), /18 Dec 2026/i);

  const sample = [
    { status: "PRESENT" },
    { status: "PRESENT" },
    { status: "ABSENT" },
    { status: "LEAVE" },
    { status: "NOT_MARKED" }, // Always excluded
  ];

  const ex = computeAttendanceStats(sample, "EXCLUDE");
  assert.equal(ex.markedSessions, 3); // 2P + 1A
  assert.equal(ex.percentage, 66.7);

  const asPres = computeAttendanceStats(sample, "COUNT_AS_PRESENT");
  assert.equal(asPres.markedSessions, 4); // 2P + 1A + 1L
  assert.equal(asPres.attendedCount, 3);
  assert.equal(asPres.percentage, 75);

  const asAbs = computeAttendanceStats(sample, "COUNT_AS_ABSENT");
  assert.equal(asAbs.markedSessions, 4);
  assert.equal(asAbs.attendedCount, 2);
  assert.equal(asAbs.percentage, 50);

  const none = computeAttendanceStats([{ status: "NOT_MARKED" }], "EXCLUDE");
  assert.equal(none.hasRecords, false);
  assert.equal(none.percentage, null);
});

test("RBAC & Cohort Validation: Faculty subject check, Mentor meeting isolation, and Student marking block", async () => {
  const origSubjectFind = prisma.subject.findUnique;
  const origFacultyFind = prisma.faculty.findUnique;
  const origFacSubFind = prisma.facultySubject.findUnique;
  const origStudentFindMany = prisma.student.findMany;
  const origPresentationFind = prisma.presentation.findUnique;
  const origMeetingFind = prisma.meeting.findUnique;
  const origSettingFind = prisma.systemSetting.findMany;

  try {
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "DAILY_ATTENDANCE_ENABLED", value: "true" },
      { key: "PROJECT_ATTENDANCE_ENABLED", value: "true" },
    ];
    // Student blocked at route-guard level from marking endpoints
    const mwRes = await invokeHandler(authorize("ADMIN", "FACULTY"), {
      user: { id: "stu-1", role: "STUDENT" },
    });
    assert.equal(mwRes.res.statusCode, 403);

    // Mentor blocked from daily subject attendance
    prisma.subject.findUnique = async () => ({ id: "sub-1", code: "CS101", academicYearId: "ay-1", semesterId: "sem-1" });
    const mentorDaily = await invokeHandler(getDailySheet, {
      user: { id: "u-men", role: "MENTOR" },
      query: { subjectId: "sub-1", date: "2026-12-18" },
    });
    assert.equal(mentorDaily.err?.status, 403);

    // Unassigned Faculty blocked from another subject's daily attendance & summary
    prisma.faculty.findUnique = async () => ({ id: "fac-1" });
    prisma.facultySubject.findUnique = async () => null;
    const unauthFacDaily = await invokeHandler(getDailySheet, {
      user: { id: "u-fac", role: "FACULTY" },
      query: { subjectId: "sub-1", date: "2026-12-18" },
    });
    assert.equal(unauthFacDaily.err?.status, 403);

    const unauthFacSummary = await invokeHandler(getAttendanceSummary, {
      user: { id: "u-fac", role: "FACULTY" },
      params: { subjectId: "sub-1" },
    });
    assert.equal(unauthFacSummary.err?.status, 403);

    // Assigned Faculty cannot submit student from a different semester/cohort
    prisma.facultySubject.findUnique = async () => ({ id: "fs-1" });
    prisma.student.findMany = async () => []; // intruder student not found in subject's cohort
    const crossCohortRes = await invokeHandler(recordAttendance, {
      user: { id: "u-fac", role: "FACULTY" },
      body: {
        subjectId: "sub-1",
        date: "2026-12-18",
        records: [{ studentId: "stu-other-sem", status: "PRESENT" }],
      },
    });
    assert.equal(crossCohortRes.err?.status, 400);

    // Mentor blocked from REVIEW_1 attendance; Faculty blocked from MENTOR_MEETING attendance
    const mentorReview = await invokeHandler(getProjectAttendanceSheet, {
      user: { id: "u-men", role: "MENTOR" },
      query: { scheduledEventId: "pres-1", attendanceType: "REVIEW_1" },
    });
    assert.equal(mentorReview.err?.status, 403);

    const facMentorMeet = await invokeHandler(getProjectAttendanceSheet, {
      user: { id: "u-fac", role: "FACULTY" },
      query: { scheduledEventId: "meet-1", attendanceType: "MENTOR_MEETING" },
    });
    assert.equal(facMentorMeet.err?.status, 403);
  } finally {
    prisma.subject.findUnique = origSubjectFind;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.facultySubject.findUnique = origFacSubFind;
    prisma.student.findMany = origStudentFindMany;
    prisma.presentation.findUnique = origPresentationFind;
    prisma.meeting.findUnique = origMeetingFind;
    prisma.systemSetting.findMany = origSettingFind;
  }
});

test("Daily Attendance: Defaults to NOT_MARKED, prevents accidental overwrite without confirm, writes audit & dedup notifications", async () => {
  const origSubjectFind = prisma.subject.findUnique;
  const origStudentFindMany = prisma.student.findMany;
  const origAttFindMany = prisma.attendanceRecord.findMany;
  const origAttUpdate = prisma.attendanceRecord.update;
  const origAttUpsert = prisma.attendanceRecord.upsert;
  const origTx = prisma.$transaction;
  const origActivityCreate = prisma.activityLog.create;
  const origSettingFindMany = prisma.systemSetting.findMany;
  const origDeliveryCreate = prisma.notificationDelivery.create;
  const origDeliveryFindUnique = prisma.notificationDelivery.findUnique;
  const origDeliveryUpdate = prisma.notificationDelivery.update;
  const origDeliveryUpdateMany = prisma.notificationDelivery.updateMany;
  const origDeliveryFindMany = prisma.notificationDelivery.findMany;
  const origStuNotifCreate = prisma.studentNotification.create;

  let storedDaily = [
    {
      id: "att-1",
      studentId: "stu-1",
      subjectId: "sub-1",
      date: new Date("2026-12-17T18:30:00.000Z"),
      status: "PRESENT",
      isPresent: true,
      remarks: null,
      updatedAt: new Date(),
    },
  ];
  const auditLogs = [];
  const deliveryStore = new Map();
  let studentNotifCount = 0;

  try {
    prisma.subject.findUnique = async () => ({
      id: "sub-1",
      code: "CS501",
      name: "Capstone",
      academicYearId: "ay-1",
      semesterId: "sem-1",
      academicYear: { label: "2026-2027" },
      semester: { number: 7 },
    });
    prisma.student.findMany = async () => [
      { id: "stu-1", name: "Alice", enrollmentNumber: "E01", email: "a@test.edu", mobile: "9876543210", isActive: true, whatsappConsent: false },
      { id: "stu-2", name: "Bob", enrollmentNumber: "E02", email: "b@test.edu", mobile: "9876543211", isActive: true, whatsappConsent: false },
    ];
    prisma.attendanceRecord.findMany = async () => storedDaily;
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "ATTENDANCE_NOTIFY_ABSENT", value: "true" },
      { key: "EMAIL_NOTIFICATIONS_ENABLED", value: "false" },
    ];
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.findUnique = async ({ where }) => deliveryStore.get(where.dedupKey) || null;
    prisma.notificationDelivery.create = async ({ data }) => {
      if (deliveryStore.has(data.dedupKey)) {
        const e = new Error("Unique");
        e.code = "P2002";
        throw e;
      }
      const r = { id: `nd-${deliveryStore.size + 1}`, ...data };
      deliveryStore.set(data.dedupKey, r);
      return r;
    };
    prisma.notificationDelivery.update = async ({ where, data }) => {
      const next = { ...(deliveryStore.get(where.dedupKey) || {}), ...data };
      deliveryStore.set(where.dedupKey, next);
      return next;
    };
    prisma.notificationDelivery.updateMany = async () => ({ count: 0 });
    prisma.studentNotification.create = async ({ data }) => {
      studentNotifCount += 1;
      return { id: `sn-${studentNotifCount}`, ...data };
    };
    prisma.activityLog.create = async ({ data }) => {
      auditLogs.push(data);
      return data;
    };

    // 1. Unsaved student (Bob) defaults to NOT_MARKED, never PRESENT
    const sheetRes = await invokeHandler(getDailySheet, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { subjectId: "sub-1", date: "2026-12-18" },
    });
    assert.equal(sheetRes.res.statusCode, 200);
    assert.equal(sheetRes.res.body.hasSavedRecords, true);
    const aliceRow = sheetRes.res.body.students.find((s) => s.studentId === "stu-1");
    const bobRow = sheetRes.res.body.students.find((s) => s.studentId === "stu-2");
    assert.equal(aliceRow.status, "PRESENT");
    assert.equal(bobRow.status, "NOT_MARKED");

    // 2. Modifying saved Alice status without overwriteConfirmed triggers 409 confirmation guard
    const guardRes = await invokeHandler(recordAttendance, {
      user: { id: "u-admin", role: "ADMIN" },
      body: {
        subjectId: "sub-1",
        date: "2026-12-18",
        records: [
          { studentId: "stu-1", status: "ABSENT", remarks: "Left early" },
          { studentId: "stu-2", status: "ABSENT" },
        ],
      },
    });
    assert.equal(guardRes.res.statusCode, 409);
    assert.equal(guardRes.res.body.requiresOverwriteConfirmation, true);

    // 3. Confirmed overwrite saves corrections, logs audit diff, and notifies once (dedup)
    prisma.$transaction = async (fn) =>
      fn({
        attendanceRecord: {
          update: async ({ where, data }) => {
            const idx = storedDaily.findIndex((r) => r.id === where.id);
            storedDaily[idx] = { ...storedDaily[idx], ...data };
            return storedDaily[idx];
          },
          upsert: async ({ create }) => {
            const r = { id: `att-${storedDaily.length + 1}`, ...create };
            storedDaily.push(r);
            return r;
          },
        },
      });

    const saveRes = await invokeHandler(recordAttendance, {
      user: { id: "u-admin", role: "ADMIN" },
      body: {
        subjectId: "sub-1",
        date: "2026-12-18",
        overwriteConfirmed: true,
        records: [
          { studentId: "stu-1", status: "ABSENT", remarks: "Left early" },
          { studentId: "stu-2", status: "ABSENT" },
        ],
      },
    });
    assert.equal(saveRes.res.statusCode, 201);
    assert.equal(saveRes.res.body.correctedCount, 1);
    assert.equal(auditLogs[0].action, "ATTENDANCE_CORRECTED");
    assert.equal(auditLogs[0].metadata.changes[0].fromStatus, "PRESENT");
    assert.equal(auditLogs[0].metadata.changes[0].toStatus, "ABSENT");
    assert.equal(studentNotifCount, 2);

    // Re-saving same records does NOT send duplicate notifications
    await invokeHandler(recordAttendance, {
      user: { id: "u-admin", role: "ADMIN" },
      body: {
        subjectId: "sub-1",
        date: "2026-12-18",
        overwriteConfirmed: true,
        records: [
          { studentId: "stu-1", status: "ABSENT", remarks: "Left early" },
          { studentId: "stu-2", status: "ABSENT" },
        ],
      },
    });
    assert.equal(studentNotifCount, 2);
  } finally {
    prisma.subject.findUnique = origSubjectFind;
    prisma.student.findMany = origStudentFindMany;
    prisma.attendanceRecord.findMany = origAttFindMany;
    prisma.attendanceRecord.update = origAttUpdate;
    prisma.attendanceRecord.upsert = origAttUpsert;
    prisma.$transaction = origTx;
    prisma.activityLog.create = origActivityCreate;
    prisma.systemSetting.findMany = origSettingFindMany;
    prisma.notificationDelivery.create = origDeliveryCreate;
    prisma.notificationDelivery.findUnique = origDeliveryFindUnique;
    prisma.notificationDelivery.update = origDeliveryUpdate;
    prisma.notificationDelivery.updateMany = origDeliveryUpdateMany;
    prisma.notificationDelivery.findMany = origDeliveryFindMany;
    prisma.studentNotification.create = origStuNotifCreate;
  }
});

test("Project Attendance: Multiple sessions on same date, COMPLETED meetings stay NOT_MARKED, and rejects non-members", async () => {
  const origPresFindMany = prisma.presentation.findMany;
  const origMeetFindMany = prisma.meeting.findMany;
  const origMeetFindUnique = prisma.meeting.findUnique;
  const origProjFindFirst = prisma.project.findFirst;
  const origProjAttFindMany = prisma.projectAttendance.findMany;
  const origMentorFind = prisma.mentor.findUnique;
  const origTx = prisma.$transaction;
  const origActivityCreate = prisma.activityLog.create;
  const origSettingFind = prisma.systemSetting.findMany;

  const projectAttStore = new Map();

  try {
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "PROJECT_ATTENDANCE_ENABLED", value: "true" },
    ];
    prisma.activityLog.create = async () => ({});
    prisma.mentor.findUnique = async () => ({ id: "men-1" });

    // Same date 2026-12-18: two distinct mentor meetings for proj-1, one COMPLETED
    prisma.presentation.findMany = async () => [];
    prisma.meeting.findMany = async () => [
      {
        id: "meet-am",
        projectId: "proj-1",
        mentorId: "men-1",
        facultyId: null,
        title: "Morning Architecture Sync",
        scheduledAt: new Date("2026-12-18T10:00:00+05:30"),
        timeZone: "Asia/Kolkata",
        status: "COMPLETED", // completed status MUST NOT auto-mark present!
        project: { id: "proj-1", title: "SAPMS", subjectId: "sub-1", subject: { code: "CS501", name: "Capstone" }, members: [{ studentId: "stu-1" }] },
        attendances: [],
      },
      {
        id: "meet-pm",
        projectId: "proj-1",
        mentorId: "men-1",
        facultyId: null,
        title: "Evening Code Review",
        scheduledAt: new Date("2026-12-18T17:00:00+05:30"),
        timeZone: "Asia/Kolkata",
        status: "SCHEDULED",
        project: { id: "proj-1", title: "SAPMS", subjectId: "sub-1", subject: { code: "CS501", name: "Capstone" }, members: [{ studentId: "stu-1" }] },
        attendances: [],
      },
    ];

    const eventsRes = await invokeHandler(getProjectEvents, {
      user: { id: "u-men", role: "MENTOR" },
      query: { date: "2026-12-18" },
    });
    assert.equal(eventsRes.res.statusCode, 200);
    assert.equal(eventsRes.res.body.length, 2);

    // Completed meeting still loads students as NOT_MARKED
    prisma.meeting.findUnique = async ({ where }) => ({
      id: where.id,
      projectId: "proj-1",
      mentorId: "men-1",
      title: "Morning Architecture Sync",
      scheduledAt: new Date("2026-12-18T10:00:00+05:30"),
      timeZone: "Asia/Kolkata",
      status: "COMPLETED",
    });
    prisma.project.findFirst = async () => ({
      id: "proj-1",
      title: "SAPMS",
      subjectId: "sub-1",
      subject: { code: "CS501", name: "Capstone" },
      members: [{ studentId: "stu-1", isLead: true, student: { id: "stu-1", name: "Alice", enrollmentNumber: "E01", isActive: true } }],
    });
    prisma.projectAttendance.findMany = async () => [];

    const sheetRes = await invokeHandler(getProjectAttendanceSheet, {
      user: { id: "u-men", role: "MENTOR" },
      query: { scheduledEventId: "meet-am", attendanceType: "MENTOR_MEETING" },
    });
    assert.equal(sheetRes.res.statusCode, 200);
    assert.equal(sheetRes.res.body.students[0].status, "NOT_MARKED");

    // Non-member rejected (403)
    const intruderRes = await invokeHandler(recordProjectAttendance, {
      user: { id: "u-men", role: "MENTOR" },
      body: {
        scheduledEventId: "meet-am",
        attendanceType: "MENTOR_MEETING",
        records: [{ studentId: "stu-outsider", status: "PRESENT" }],
      },
    });
    assert.equal(intruderRes.err?.status, 403);

    // Valid marking for both sessions on the same date keeps records separate and unique per event
    prisma.$transaction = async (fn) =>
      fn({
        projectAttendance: {
          upsert: async ({ where, create, update }) => {
            const k = `${where.studentId_scheduledEventId_attendanceType.studentId}:${where.studentId_scheduledEventId_attendanceType.scheduledEventId}:${where.studentId_scheduledEventId_attendanceType.attendanceType}`;
            const val = projectAttStore.has(k) ? { ...projectAttStore.get(k), ...update } : { id: `pa-${projectAttStore.size + 1}`, ...create };
            projectAttStore.set(k, val);
            return val;
          },
        },
      });

    await invokeHandler(recordProjectAttendance, {
      user: { id: "u-men", role: "MENTOR" },
      body: {
        scheduledEventId: "meet-am",
        attendanceType: "MENTOR_MEETING",
        records: [{ studentId: "stu-1", status: "PRESENT" }],
      },
    });
    await invokeHandler(recordProjectAttendance, {
      user: { id: "u-men", role: "MENTOR" },
      body: {
        scheduledEventId: "meet-pm",
        attendanceType: "MENTOR_MEETING",
        records: [{ studentId: "stu-1", status: "ABSENT" }],
      },
    });
    assert.equal(projectAttStore.get("stu-1:meet-am:MENTOR_MEETING").status, "PRESENT");
    assert.equal(projectAttStore.get("stu-1:meet-pm:MENTOR_MEETING").status, "ABSENT");
  } finally {
    prisma.presentation.findMany = origPresFindMany;
    prisma.meeting.findMany = origMeetFindMany;
    prisma.meeting.findUnique = origMeetFindUnique;
    prisma.project.findFirst = origProjFindFirst;
    prisma.projectAttendance.findMany = origProjAttFindMany;
    prisma.mentor.findUnique = origMentorFind;
    prisma.$transaction = origTx;
    prisma.activityLog.create = origActivityCreate;
    prisma.systemSetting.findMany = origSettingFind;
  }
});

test("Optional Attendance & MIN_ATTENDANCE_FOR_IDEA: Daily-only idea rule & leave policy enforcement", async () => {
  const origProjectFind = prisma.project.findUnique;
  const origSettingFindMany = prisma.systemSetting.findMany;
  const origAttFindMany = prisma.attendanceRecord.findMany;
  const origTx = prisma.$transaction;
  const origProjectUpdate = prisma.project.update;
  const origActivityCreate = prisma.activityLog.create;
  const origNotifCreate = prisma.notification.create;
  const origDelFindMany = prisma.notificationDelivery.findMany;
  const origDelCreate = prisma.notificationDelivery.create;
  const origDelUpdate = prisma.notificationDelivery.update;

  try {
    prisma.project.findUnique = async () => ({
      id: "proj-1",
      subjectId: "sub-1",
      title: "Smart System",
      members: [{ studentId: "stu-1" }],
      faculty: null,
    });
    prisma.project.update = async () => ({});
    prisma.activityLog.create = async () => ({});
    prisma.notification.create = async ({ data }) => ({ id: "n1", ...data });
    prisma.notificationDelivery.findMany = async () => [];
    prisma.notificationDelivery.create = async ({ data }) => ({ id: "d1", ...data });
    prisma.notificationDelivery.update = async ({ data }) => data;
    prisma.$transaction = async () => ({});

    // 1. Optional by default (ATTENDANCE_ENABLED=false): 0% daily attendance still allows idea submission
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "false" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
    ];
    prisma.attendanceRecord.findMany = async () => [{ status: "ABSENT" }, { status: "ABSENT" }];

    const optionalOk = await invokeHandler(submitProjectIdea, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { title: "My Idea", abstract: "Desc", problemStatement: "Prob" },
    });
    assert.equal(optionalOk.res.statusCode, 200);

    // 2. Enabled + MIN_ATTENDANCE_FOR_IDEA=75: blocks when student daily % is 50%
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
      { key: "ATTENDANCE_LEAVE_POLICY", value: "EXCLUDE" },
    ];
    prisma.attendanceRecord.findMany = async () => [{ status: "PRESENT" }, { status: "ABSENT" }];

    const blockedRes = await invokeHandler(submitProjectIdea, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { title: "My Idea", abstract: "Desc", problemStatement: "Prob" },
    });
    assert.equal(blockedRes.res.statusCode, 403);
    assert.match(blockedRes.res.body.message, /75% daily attendance/);

    // 3. Enabled + LEAVE counts as PRESENT -> 2/2 = 100% -> Allowed!
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
      { key: "ATTENDANCE_LEAVE_POLICY", value: "COUNT_AS_PRESENT" },
    ];
    prisma.attendanceRecord.findMany = async () => [{ status: "PRESENT" }, { status: "LEAVE" }];

    const leavePass = await invokeHandler(submitProjectIdea, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { title: "My Idea", abstract: "Desc", problemStatement: "Prob" },
    });
    assert.equal(leavePass.res.statusCode, 200);
  } finally {
    prisma.project.findUnique = origProjectFind;
    prisma.systemSetting.findMany = origSettingFindMany;
    prisma.attendanceRecord.findMany = origAttFindMany;
    prisma.$transaction = origTx;
    prisma.project.update = origProjectUpdate;
    prisma.activityLog.create = origActivityCreate;
    prisma.notification.create = origNotifCreate;
    prisma.notificationDelivery.findMany = origDelFindMany;
    prisma.notificationDelivery.create = origDelCreate;
    prisma.notificationDelivery.update = origDelUpdate;
  }
});

test("Student Attendance Dashboard, Privacy & Report Export Permissions", async () => {
  const origStuFind = prisma.student.findUnique;
  const origSubFindMany = prisma.subject.findMany;
  const origAttFindMany = prisma.attendanceRecord.findMany;
  const origProjAttFindMany = prisma.projectAttendance.findMany;
  const origSettingFindMany = prisma.systemSetting.findMany;

  try {
    prisma.settingStore = [];
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
    ];
    prisma.student.findUnique = async () => ({
      id: "stu-1",
      name: "Alice",
      enrollmentNumber: "E01",
      academicYearId: "ay-1",
      semesterId: "sem-1",
    });
    prisma.subject.findMany = async () => [
      { id: "sub-1", code: "CS501", name: "Capstone" },
      { id: "sub-2", code: "CS502", name: "Web" },
    ];
    prisma.attendanceRecord.findMany = async ({ where }) => {
      assert.equal(where.studentId, "stu-1"); // Privacy: strictly scoped to caller studentId
      return [
        { id: "d1", studentId: "stu-1", subjectId: "sub-1", date: new Date("2026-12-18T00:00:00+05:30"), status: "PRESENT", isPresent: true, subject: { id: "sub-1", code: "CS501", name: "Capstone" } },
      ];
    };
    prisma.projectAttendance.findMany = async ({ where }) => {
      assert.equal(where.studentId, "stu-1");
      return [
        {
          id: "p1",
          studentId: "stu-1",
          subjectId: "sub-1",
          projectId: "proj-1",
          attendanceType: "REVIEW_1",
          status: "ABSENT",
          sessionAt: new Date("2026-12-18T11:00:00+05:30"),
          timeZone: "Asia/Kolkata",
          subject: { id: "sub-1", code: "CS501", name: "Capstone" },
          project: { id: "proj-1", title: "SAPMS" },
          presentation: { id: "pres-1", title: "Review 1" },
          meeting: null,
        },
      ];
    };

    // Student dashboard keeps daily (100%) and project (0%) separate, and marks CS502 hasRecords=false
    const myRes = await invokeHandler(getMyAttendance, {
      user: { id: "stu-1", role: "STUDENT" },
      query: {},
    });
    assert.equal(myRes.res.statusCode, 200);
    assert.equal(myRes.res.body.dailySummary.percentage, 100);
    assert.equal(myRes.res.body.projectSummary.percentage, 0);
    assert.equal(myRes.res.body.reviewSummary.percentage, 0);
    assert.equal(myRes.res.body.eligibility.isEligibleForIdea, true); // Daily is 100% despite Review 1 absence
    const cs502 = myRes.res.body.subjectBreakdown.find((s) => s.subject.id === "sub-2");
    assert.equal(cs502.hasRecords, false);
    assert.equal(cs502.percentage, null);

    // Student blocked from exporting department-wide / other reports (403)
    const unauthExport = await invokeHandler(exportAttendanceReport, {
      user: { id: "stu-1", role: "STUDENT" },
      query: { reportType: "project", format: "pdf" },
    });
    assert.equal(unauthExport.err?.status, 403);

    // Student CAN export own attendance report as PDF & XLSX
    const pdfRes = await invokeHandler(exportAttendanceReport, {
      user: { id: "stu-1", role: "STUDENT" },
      query: { reportType: "student", format: "pdf" },
    });
    assert.equal(pdfRes.err, null);
    assert.ok(Buffer.isBuffer(pdfRes.res.body));
    assert.equal(pdfRes.res.headers["Content-Type"], "application/pdf");

    const xlsxRes = await invokeHandler(exportAttendanceReport, {
      user: { id: "stu-1", role: "STUDENT" },
      query: { reportType: "student", format: "xlsx" },
    });
    assert.equal(xlsxRes.err, null);
    assert.ok(Buffer.isBuffer(xlsxRes.res.body));
  } finally {
    prisma.student.findUnique = origStuFind;
    prisma.subject.findMany = origSubFindMany;
    prisma.attendanceRecord.findMany = origAttFindMany;
    prisma.projectAttendance.findMany = origProjAttFindMany;
    prisma.systemSetting.findMany = origSettingFindMany;
  }
});

test("Non-Destructive Preservation: Live DB retains existing AttendanceRecord rows with backfilled status", async () => {
  const count = await prisma.attendanceRecord.count();
  assert.ok(count > 0, "Pre-existing daily attendance records must be preserved after migration");

  const sample = await prisma.attendanceRecord.findFirst({
    select: { id: true, isPresent: true, status: true, attendanceType: true },
  });
  assert.ok(sample);
  assert.equal(sample.attendanceType, "DAILY");
  assert.equal(sample.status, sample.isPresent ? "PRESENT" : "ABSENT");
});
