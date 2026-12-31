require("dotenv/config");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

const prisma = require("../src/config/prisma");
const attendanceRoutes = require("../src/routes/attendance.routes");
const { errorHandler, notFoundHandler } = require("../src/middleware/error.middleware");
const { submitProjectIdea } = require("../src/controllers/project.controller");
const {
  parseIstDateWindow,
  parseStrictAttendanceStatus,
  validateSubmittedAttendanceRecords,
  classifyMeetingAttendanceType,
  computeAttendanceStats,
} = require("../src/utils/attendanceUtils");

// Ensure tests never send real emails or Cloud WhatsApp messages
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "test-secret-key";

function makeToken(user) {
  return jwt.sign(
    { id: user.id, role: user.role, email: user.email },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: "15m" }
  );
}

function invokeController(handler, { user, query = {}, params = {}, body = {} }) {
  return new Promise((resolve) => {
    const req = { user, query, params, body };
    const res = {
      statusCode: 200,
      headers: {},
      body: undefined,
      setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      json(d) { this.body = d; resolve({ res, err: null }); return this; },
      send(d) { this.body = d; resolve({ res, err: null }); return this; },
    };
    handler(req, res, (err) => resolve({ res, err }));
  });
}

async function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/attendance", attendanceRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, baseUrl };
}

async function apiFetch(baseUrl, path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const data = await res.json();
    return { status: res.status, headers: res.headers, data };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buffer: buf };
}

test("Validation Helpers: Invalid calendar dates, statuses, duplicate studentIds, and meeting classification", () => {
  // Invalid calendar dates MUST be rejected (not silently roll into March)
  assert.equal(parseIstDateWindow("2026-02-31"), null);
  assert.equal(parseIstDateWindow("2026-04-31"), null);
  assert.ok(parseIstDateWindow("2026-02-28"));

  // Strict status validation
  assert.equal(parseStrictAttendanceStatus("PRESENT"), "PRESENT");
  assert.equal(parseStrictAttendanceStatus("not_marked"), "NOT_MARKED");
  assert.equal(parseStrictAttendanceStatus("UNKNOWN_STATE"), null);
  assert.equal(parseStrictAttendanceStatus(null, undefined), null);

  // Duplicate studentId rejection
  const dup = validateSubmittedAttendanceRecords([
    { studentId: "stu-1", status: "PRESENT" },
    { studentId: "stu-1", status: "ABSENT" },
  ]);
  assert.equal(dup.valid, false);
  assert.match(dup.message, /Duplicate studentId/i);

  const badStatus = validateSubmittedAttendanceRecords([
    { studentId: "stu-1", status: "EXCUSED" },
  ]);
  assert.equal(badStatus.valid, false);

  // Backend meeting classification is independent of caller role
  assert.equal(classifyMeetingAttendanceType({ mentorId: "m1", facultyId: null }), "MENTOR_MEETING");
  assert.equal(classifyMeetingAttendanceType({ mentorId: null, facultyId: "f1" }), "FACULTY_MEETING");
  assert.equal(
    classifyMeetingAttendanceType({
      mentorId: "m1",
      facultyId: "f1",
      conductedById: "u-men-1",
      project: { mentor: { userId: "u-men-1" }, faculty: { userId: "u-fac-1" } },
    }),
    "MENTOR_MEETING"
  );
  assert.equal(
    classifyMeetingAttendanceType({
      mentorId: "m1",
      facultyId: "f1",
      conductedById: "u-fac-1",
      project: { mentor: { userId: "u-men-1" }, faculty: { userId: "u-fac-1" } },
    }),
    "FACULTY_MEETING"
  );
});

test("Frontend Filter Switching: Irrelevant report filters reset cleanly without breaking exports", async () => {
  const filtersMod = await import("../../frontend/src/utils/attendanceFilters.js");
  const {
    getFilteredSemesters,
    formatSemesterLabel,
    getCleanFiltersForReportType,
    buildReportRequestParams,
  } = filtersMod;

  const years = [
    { id: "ay-25", label: "2025-26" },
    { id: "ay-26", label: "2026-27" },
  ];
  const semesters = [];
  for (const y of years) {
    for (let n = 1; n <= 8; n += 1) {
      semesters.push({ id: `${y.id}-s${n}`, number: n, academicYearId: y.id, academicYear: y });
    }
  }

  assert.equal(getFilteredSemesters(semesters, years, "ay-25").length, 8);
  assert.equal(getFilteredSemesters(semesters, years, "").length, 16);
  assert.equal(formatSemesterLabel(semesters[0], years, ""), "Semester 1 (2025-26)");
  assert.equal(formatSemesterLabel(semesters[0], years, "ay-25"), "Semester 1");

  const monthlyCleaned = getCleanFiltersForReportType(
    { academicYearId: "ay-26", studentId: "stu-1", startDate: "2026-12-01", attendanceType: "REVIEW_1", month: "" },
    "monthly"
  );
  assert.equal(monthlyCleaned.studentId, "");
  assert.equal(monthlyCleaned.startDate, "");
  assert.equal(monthlyCleaned.attendanceType, "");
  assert.equal(monthlyCleaned.academicYearId, "ay-26");

  const fromMonthlyToReview = getCleanFiltersForReportType(
    { academicYearId: "ay-26", month: "2026-12", attendanceType: "MENTOR_MEETING" },
    "review"
  );
  assert.equal(fromMonthlyToReview.month, "");
  assert.equal(fromMonthlyToReview.attendanceType, "");

  const studentParams = buildReportRequestParams("student", {
    studentId: "stu-1",
    attendanceType: "MENTOR_MEETING",
    startDate: "2026-12-01",
  });
  assert.deepEqual(studentParams, {
    reportType: "student",
    studentId: "stu-1",
    attendanceType: "MENTOR_MEETING",
    startDate: "2026-12-01",
  });
});

test("Real Express HTTP Integration: All 4 Roles RBAC, Meeting Reports, Integrity, Concurrency, WhatsApp & Un-truncated Totals", async () => {
  // Save originals
  const originals = {
    userFindUnique: prisma.user.findUnique,
    studentFindUnique: prisma.student.findUnique,
    studentFindMany: prisma.student.findMany,
    facultyFindUnique: prisma.faculty.findUnique,
    facSubFindUnique: prisma.facultySubject.findUnique,
    facSubFindMany: prisma.facultySubject.findMany,
    mentorFindUnique: prisma.mentor.findUnique,
    subjectFindUnique: prisma.subject.findUnique,
    semesterFindUnique: prisma.semester.findUnique,
    projectFindUnique: prisma.project.findUnique,
    projectFindFirst: prisma.project.findFirst,
    projectFindMany: prisma.project.findMany,
    projectMemberFindMany: prisma.projectMember.findMany,
    presentationFindUnique: prisma.presentation.findUnique,
    presentationFindMany: prisma.presentation.findMany,
    meetingFindUnique: prisma.meeting.findUnique,
    meetingFindMany: prisma.meeting.findMany,
    attFindMany: prisma.attendanceRecord.findMany,
    attFindFirst: prisma.attendanceRecord.findFirst,
    projAttFindMany: prisma.projectAttendance.findMany,
    projAttFindFirst: prisma.projectAttendance.findFirst,
    activityFindMany: prisma.activityLog.findMany,
    activityCreate: prisma.activityLog.create,
    settingFindMany: prisma.systemSetting.findMany,
    tx: prisma.$transaction,
  };

  const { server, baseUrl } = await startTestServer();

  try {
    const users = {
      "u-admin": { id: "u-admin", email: "admin@sapms.edu", role: "ADMIN", name: "HOD Admin", isActive: true },
      "u-fac": { id: "u-fac", email: "fac@sapms.edu", role: "FACULTY", name: "Prof. Guide", isActive: true },
      "u-fac-other": { id: "u-fac-other", email: "other@sapms.edu", role: "FACULTY", name: "Prof. Other", isActive: true },
      "u-men": { id: "u-men", email: "mentor@sapms.edu", role: "MENTOR", name: "Mentor One", isActive: true },
      "u-off": { id: "u-off", email: "off@sapms.edu", role: "FACULTY", name: "Disabled", isActive: false },
    };
    const students = {
      "stu-1": { id: "stu-1", email: "alice@sapms.edu", name: "Alice", enrollmentNumber: "EN01", mobile: "9876543210", academicYearId: "ay-26", semesterId: "sem-7", isActive: true, whatsappConsent: false },
      "stu-2": { id: "stu-2", email: "bob@sapms.edu", name: "Bob", enrollmentNumber: "EN02", mobile: "9876543211", academicYearId: "ay-26", semesterId: "sem-7", isActive: true, whatsappConsent: false },
      "stu-outsider": { id: "stu-outsider", email: "out@sapms.edu", name: "Outsider", enrollmentNumber: "EN99", mobile: "9876543299", academicYearId: "ay-26", semesterId: "sem-8", isActive: true, whatsappConsent: false },
    };

    const tokens = {
      admin: makeToken(users["u-admin"]),
      faculty: makeToken(users["u-fac"]),
      otherFaculty: makeToken(users["u-fac-other"]),
      mentor: makeToken(users["u-men"]),
      disabled: makeToken(users["u-off"]),
      student: makeToken({ id: "stu-1", role: "STUDENT", email: "alice@sapms.edu" }),
    };

    let settingsRows = [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "DAILY_ATTENDANCE_ENABLED", value: "true" },
      { key: "PROJECT_ATTENDANCE_ENABLED", value: "true" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
      { key: "ATTENDANCE_LEAVE_POLICY", value: "EXCLUDE" },
      { key: "EMAIL_NOTIFICATIONS_ENABLED", value: "false" },
      { key: "WHATSAPP_CLOUD_ENABLED", value: "false" },
    ];

    const updatedAtT1 = new Date("2026-12-20T09:00:00.000Z");
    const updatedAtT2 = new Date("2026-12-20T09:05:00.000Z");

    const dailyRecords = [
      {
        id: "dr-1",
        studentId: "stu-1",
        subjectId: "sub-7",
        date: new Date("2026-12-18T00:00:00+05:30"),
        status: "ABSENT",
        isPresent: false,
        attendanceType: "DAILY",
        remarks: "Sick",
        updatedAt: updatedAtT1,
        student: students["stu-1"],
        subject: { id: "sub-7", code: "CS701", name: "Capstone", academicYearId: "ay-26", semesterId: "sem-7" },
        recordedBy: { id: "u-fac", name: "Prof. Guide" },
      },
    ];

    const projAttendanceRows = [
      {
        id: "pa-r1",
        studentId: "stu-1",
        subjectId: "sub-7",
        projectId: "proj-1",
        attendanceType: "REVIEW_1",
        scheduledEventId: "pres-r1",
        presentationId: "pres-r1",
        meetingId: null,
        status: "PRESENT",
        sessionAt: new Date("2026-12-19T10:00:00+05:30"),
        timeZone: "Asia/Kolkata",
        remarks: "Good",
        updatedAt: updatedAtT1,
        student: students["stu-1"],
        project: { id: "proj-1", title: "SAPMS" },
        subject: { id: "sub-7", code: "CS701", name: "Capstone" },
        presentation: { id: "pres-r1", title: "Review 1 Panel" },
        meeting: null,
        recordedBy: { id: "u-fac", name: "Prof. Guide" },
      },
      {
        id: "pa-mm1",
        studentId: "stu-1",
        subjectId: "sub-7",
        projectId: "proj-1",
        attendanceType: "MENTOR_MEETING",
        scheduledEventId: "meet-men-1",
        presentationId: null,
        meetingId: "meet-men-1",
        status: "ABSENT",
        sessionAt: new Date("2026-12-19T15:00:00+05:30"),
        timeZone: "Asia/Kolkata",
        remarks: "Missed sync",
        updatedAt: updatedAtT1,
        student: students["stu-1"],
        project: { id: "proj-1", title: "SAPMS" },
        subject: { id: "sub-7", code: "CS701", name: "Capstone" },
        presentation: null,
        meeting: { id: "meet-men-1", title: "Mentor Sync 1" },
        recordedBy: { id: "u-men", name: "Mentor One" },
      },
      {
        id: "pa-fm1",
        studentId: "stu-1",
        subjectId: "sub-7",
        projectId: "proj-1",
        attendanceType: "FACULTY_MEETING",
        scheduledEventId: "meet-fac-1",
        presentationId: null,
        meetingId: "meet-fac-1",
        status: "PRESENT",
        sessionAt: new Date("2026-12-19T16:30:00+05:30"),
        timeZone: "Asia/Kolkata",
        remarks: null,
        updatedAt: updatedAtT1,
        student: students["stu-1"],
        project: { id: "proj-1", title: "SAPMS" },
        subject: { id: "sub-7", code: "CS701", name: "Capstone" },
        presentation: null,
        meeting: { id: "meet-fac-1", title: "Faculty Sync 1" },
        recordedBy: { id: "u-fac", name: "Prof. Guide" },
      },
    ];

    const pickSelect = (row, select) => {
      if (!row || !select) return row;
      const out = {};
      for (const [k, v] of Object.entries(select)) {
        if (v) out[k] = row[k];
      }
      return out;
    };

    prisma.user.findUnique = async ({ where }) => users[where.id] || null;
    prisma.student.findUnique = async ({ where }) => students[where.id] || null;
    prisma.student.findMany = async ({ where, select }) => {
      const ids = where?.id?.in;
      const base = Array.isArray(ids)
        ? ids.map((id) => students[id]).filter((s) => s && (!where.semesterId || s.semesterId === where.semesterId))
        : [students["stu-1"], students["stu-2"]];
      return base.map((s) => pickSelect(s, select));
    };
    prisma.systemSetting.findMany = async () => settingsRows;
    prisma.faculty.findUnique = async ({ where }) =>
      where.userId === "u-fac"
        ? { id: "fac-1", subjects: [{ subjectId: "sub-7", subject: { academicYearId: "ay-26", semesterId: "sem-7" } }] }
        : { id: "fac-other", subjects: [] };
    prisma.facultySubject.findUnique = async ({ where }) =>
      where.facultyId_subjectId?.facultyId === "fac-1" && where.facultyId_subjectId?.subjectId === "sub-7"
        ? { id: "fs-1" }
        : null;
    prisma.facultySubject.findMany = async ({ where }) =>
      where.facultyId === "fac-1"
        ? [{ subjectId: "sub-7", subject: { academicYearId: "ay-26", semesterId: "sem-7" } }]
        : [];
    prisma.mentor.findUnique = async ({ where }) => (where.userId === "u-men" ? { id: "men-1" } : null);
    prisma.semester.findUnique = async ({ where }) =>
      where.id === "sem-7" ? { id: "sem-7", academicYearId: "ay-26" } : null;
    prisma.subject.findUnique = async ({ where }) =>
      where.id === "sub-7"
        ? {
            id: "sub-7",
            code: "CS701",
            name: "Capstone",
            academicYearId: "ay-26",
            semesterId: "sem-7",
            academicYear: { label: "2026-27" },
            semester: { number: 7 },
          }
        : null;
    prisma.project.findUnique = async ({ where }) =>
      where.id === "proj-1"
        ? { id: "proj-1", title: "SAPMS", academicYearId: "ay-26", subjectId: "sub-7", subject: { semesterId: "sem-7" } }
        : null;
    prisma.project.findFirst = async ({ where }) => {
      const str = JSON.stringify(where || {});
      if (str.includes("fac-other")) return null;
      return {
        id: "proj-1",
        title: "SAPMS",
        subjectId: "sub-7",
        subject: { id: "sub-7", code: "CS701", name: "Capstone", academicYearId: "ay-26", semesterId: "sem-7" },
        members: [{ studentId: "stu-1", isLead: true, student: students["stu-1"] }],
      };
    };
    prisma.project.findMany = async () => [
      { id: "proj-1", title: "SAPMS", subjectId: "sub-7", subject: { id: "sub-7", code: "CS701", name: "Capstone" } },
    ];
    prisma.projectMember.findMany = async () => [{ studentId: "stu-1", student: students["stu-1"] }];
    prisma.presentation.findUnique = async ({ where }) => {
      if (where.id === "pres-r1") {
        return { id: "pres-r1", projectId: "proj-1", title: "Review 1 Panel", scheduledAt: new Date("2026-12-19T10:00:00+05:30"), timeZone: "Asia/Kolkata", type: "INTERNAL" };
      }
      if (where.id === "pres-final") {
        return { id: "pres-final", projectId: "proj-1", title: "Final Defense", scheduledAt: new Date("2026-12-22T10:00:00+05:30"), timeZone: "Asia/Kolkata", type: "FINAL" };
      }
      return null;
    };
    prisma.meeting.findUnique = async ({ where }) => {
      if (where.id === "meet-men-1") {
        return {
          id: "meet-men-1",
          projectId: "proj-1",
          mentorId: "men-1",
          facultyId: null,
          title: "Mentor Sync 1",
          scheduledAt: new Date("2026-12-19T15:00:00+05:30"),
          timeZone: "Asia/Kolkata",
          status: "COMPLETED",
        };
      }
      if (where.id === "meet-cancelled") {
        return {
          id: "meet-cancelled",
          projectId: "proj-1",
          mentorId: "men-1",
          facultyId: null,
          title: "Cancelled Sync",
          scheduledAt: new Date("2026-12-21T15:00:00+05:30"),
          timeZone: "Asia/Kolkata",
          status: "CANCELLED",
        };
      }
      return null;
    };
    prisma.attendanceRecord.findMany = async ({ where }) => {
      if (where?.id === "__none__") return [];
      return dailyRecords;
    };
    prisma.attendanceRecord.findFirst = async ({ where }) =>
      dailyRecords.find((r) => r.studentId === where.studentId && r.subjectId === where.subjectId) || null;
    prisma.projectAttendance.findMany = async ({ where }) => {
      return projAttendanceRows.filter((row) => {
        if (where?.scheduledEventId && row.scheduledEventId !== where.scheduledEventId) return false;
        if (where?.attendanceType) {
          if (typeof where.attendanceType === "string" && row.attendanceType !== where.attendanceType) return false;
          if (where.attendanceType?.in && !where.attendanceType.in.includes(row.attendanceType)) return false;
        }
        return true;
      });
    };
    prisma.projectAttendance.findFirst = async ({ where }) =>
      projAttendanceRows.find(
        (r) => r.studentId === where.studentId && r.scheduledEventId === where.scheduledEventId && r.attendanceType === where.attendanceType
      ) || null;

    prisma.activityLog.findMany = async () => [
      { id: "log-rev", action: "PROJECT_ATTENDANCE_CORRECTED", entityType: "ProjectAttendance", projectId: "proj-1", createdAt: updatedAtT1, metadata: { attendanceType: "REVIEW_1", projectId: "proj-1" }, user: { id: "u-fac", name: "Prof. Guide", role: "FACULTY" }, project: { id: "proj-1", title: "SAPMS" } },
      { id: "log-men", action: "PROJECT_ATTENDANCE_CORRECTED", entityType: "ProjectAttendance", projectId: "proj-1", createdAt: updatedAtT1, metadata: { attendanceType: "MENTOR_MEETING", projectId: "proj-1" }, user: { id: "u-men", name: "Mentor One", role: "MENTOR" }, project: { id: "proj-1", title: "SAPMS" } },
    ];
    prisma.activityLog.create = async () => ({});

    // 1. Auth failures: no token -> 401; deactivated user -> 403
    assert.equal((await apiFetch(baseUrl, "/api/attendance/my")).status, 401);
    assert.equal((await apiFetch(baseUrl, "/api/attendance/reports?reportType=meeting", { token: tokens.disabled })).status, 403);

    // 2. Fix verification: Meeting Attendance Report works for Admin, Faculty, Mentor with strict role scoping + exports
    const adminMeet = await apiFetch(baseUrl, "/api/attendance/reports?reportType=meeting", { token: tokens.admin });
    assert.equal(adminMeet.status, 200);
    assert.equal(adminMeet.data.rows.length, 2); // Both MENTOR_MEETING & FACULTY_MEETING

    const facMeet = await apiFetch(baseUrl, "/api/attendance/reports?reportType=meeting", { token: tokens.faculty });
    assert.equal(facMeet.status, 200);
    assert.equal(facMeet.data.rows.length, 1);
    assert.equal(facMeet.data.rows[0].type, "Faculty Meeting");

    // Subsequent filter cannot bypass faculty restriction to access MENTOR_MEETING
    const facMentorHack = await apiFetch(baseUrl, "/api/attendance/reports?reportType=meeting&attendanceType=MENTOR_MEETING", { token: tokens.faculty });
    assert.equal(facMentorHack.status, 403);

    const menMeet = await apiFetch(baseUrl, "/api/attendance/reports?reportType=meeting", { token: tokens.mentor });
    assert.equal(menMeet.status, 200);
    assert.equal(menMeet.data.rows.length, 1);
    assert.equal(menMeet.data.rows[0].type, "Mentor Meeting");

    for (const fmt of ["pdf", "xlsx", "csv"]) {
      const exp = await apiFetch(baseUrl, `/api/attendance/reports/export?reportType=meeting&format=${fmt}`, { token: tokens.mentor });
      assert.equal(exp.status, 200);
      assert.ok(exp.buffer.length > 20);
    }

    // Mentor blocked from daily/review/monthly/subject reports & daily history
    assert.equal((await apiFetch(baseUrl, "/api/attendance/reports?reportType=daily", { token: tokens.mentor })).status, 403);
    assert.equal((await apiFetch(baseUrl, "/api/attendance/reports?reportType=review", { token: tokens.mentor })).status, 403);
    assert.equal((await apiFetch(baseUrl, "/api/attendance/history?attendanceType=DAILY", { token: tokens.mentor })).status, 403);

    // 3. Mentor audit log isolation on shared project
    const menLogs = await apiFetch(baseUrl, "/api/attendance/audit-logs?projectId=proj-1", { token: tokens.mentor });
    assert.equal(menLogs.status, 200);
    assert.equal(menLogs.data.length, 1);
    assert.equal(menLogs.data[0].id, "log-men");

    assert.equal((await apiFetch(baseUrl, "/api/attendance/audit-logs?subjectId=sub-7", { token: tokens.mentor })).status, 403);
    const facLogs = await apiFetch(baseUrl, "/api/attendance/audit-logs?projectId=proj-1", { token: tokens.faculty });
    assert.equal(facLogs.status, 200);
    assert.equal(facLogs.data.length, 1);
    assert.equal(facLogs.data[0].id, "log-rev");

    // 4. Review & meeting integrity + no raw mobile leaked in daily/project sheets
    const dailySheet = await apiFetch(baseUrl, "/api/attendance/daily?subjectId=sub-7&date=2026-12-18", { token: tokens.faculty });
    assert.equal(dailySheet.status, 200);
    assert.equal(dailySheet.data.students[0].student.mobile, undefined);
    assert.equal(dailySheet.data.students[0].student.hasPhone, true);

    // Cancelled meeting rejected
    const cancelledRes = await apiFetch(baseUrl, "/api/attendance/project-sheet?scheduledEventId=meet-cancelled&attendanceType=MENTOR_MEETING", { token: tokens.mentor });
    assert.equal(cancelledRes.status, 400);

    // Mismatched review type on FINAL presentation rejected (400)
    const wrongFinal = await apiFetch(baseUrl, "/api/attendance/project", {
      method: "POST",
      token: tokens.faculty,
      body: { scheduledEventId: "pres-final", attendanceType: "REVIEW_1", records: [{ studentId: "stu-1", status: "PRESENT" }] },
    });
    assert.equal(wrongFinal.status, 400);

    // Conflicting attendanceType for already-recorded presentation rejected (409)
    const conflictType = await apiFetch(baseUrl, "/api/attendance/project", {
      method: "POST",
      token: tokens.faculty,
      body: { scheduledEventId: "pres-r1", attendanceType: "REVIEW_2", records: [{ studentId: "stu-1", status: "PRESENT" }] },
    });
    assert.equal(conflictType.status, 409);

    // Backend rejects ADMIN trying to mark mentor-only meeting as FACULTY_MEETING
    const badClass = await apiFetch(baseUrl, "/api/attendance/project", {
      method: "POST",
      token: tokens.admin,
      body: { scheduledEventId: "meet-men-1", attendanceType: "FACULTY_MEETING", records: [{ studentId: "stu-1", status: "PRESENT" }] },
    });
    assert.equal(badClass.status, 400);

    // 5. Validation + Concurrent Overwrite Protection
    const invalidDatePost = await apiFetch(baseUrl, "/api/attendance/daily", {
      method: "POST",
      token: tokens.faculty,
      body: { subjectId: "sub-7", date: "2026-02-31", records: [{ studentId: "stu-1", status: "PRESENT" }] },
    });
    assert.equal(invalidDatePost.status, 400);

    const dupStudentPost = await apiFetch(baseUrl, "/api/attendance/daily", {
      method: "POST",
      token: tokens.faculty,
      body: {
        subjectId: "sub-7",
        date: "2026-12-18",
        records: [
          { studentId: "stu-1", status: "PRESENT" },
          { studentId: "stu-1", status: "ABSENT" },
        ],
      },
    });
    assert.equal(dupStudentPost.status, 400);

    // Stale expectedUpdatedAt rejected even with overwriteConfirmed: true
    dailyRecords[0].updatedAt = updatedAtT2;
    const staleConcurrent = await apiFetch(baseUrl, "/api/attendance/daily", {
      method: "POST",
      token: tokens.faculty,
      body: {
        subjectId: "sub-7",
        date: "2026-12-18",
        overwriteConfirmed: true,
        records: [{ studentId: "stu-1", status: "PRESENT", expectedUpdatedAt: updatedAtT1.toISOString() }],
      },
    });
    assert.equal(staleConcurrent.status, 409);
    assert.equal(staleConcurrent.data.concurrentConflict, true);

    // 6. WhatsApp Link Authorization & Saved-only enforcement
    const unauthWa = await apiFetch(baseUrl, "/api/attendance/whatsapp-link?studentId=stu-1&subjectId=sub-7&date=2026-12-18", { token: tokens.otherFaculty });
    assert.equal(unauthWa.status, 403);

    const missingCtxWa = await apiFetch(baseUrl, "/api/attendance/whatsapp-link?studentId=stu-1", { token: tokens.faculty });
    assert.equal(missingCtxWa.status, 400);

    const unsavedWa = await apiFetch(baseUrl, "/api/attendance/whatsapp-link?studentId=stu-2&subjectId=sub-7&date=2026-12-18", { token: tokens.faculty });
    assert.equal(unsavedWa.status, 400);

    const validWa = await apiFetch(baseUrl, "/api/attendance/whatsapp-link?studentId=stu-1&subjectId=sub-7&date=2026-12-18", { token: tokens.faculty });
    assert.equal(validWa.status, 200);
    assert.match(validWa.data.url, /^https:\/\/wa\.me\/919876543210\?/);
    assert.match(decodeURIComponent(validWa.data.url), /ABSENT/); // built from saved status only!
    assert.equal(validWa.data.phone, undefined); // no raw phone leaked

    // 7. Student read-only isolation + Report Students selector
    assert.equal((await apiFetch(baseUrl, "/api/attendance/report-students", { token: tokens.student })).status, 403);
    const adminStuList = await apiFetch(baseUrl, "/api/attendance/report-students", { token: tokens.admin });
    assert.equal(adminStuList.status, 200);
    assert.equal(adminStuList.data[0].passwordHash, undefined);
    assert.equal(adminStuList.data[0].mobile, undefined);

    const myRes = await apiFetch(baseUrl, "/api/attendance/my", { token: tokens.student });
    assert.equal(myRes.status, 200);
    assert.equal(myRes.data.dailySummary.percentage, 0);
    assert.equal(myRes.data.reviewSummary.percentage, 100);
    assert.equal(myRes.data.meetingSummary.percentage, 50); // 1 PRESENT + 1 ABSENT

    // 8. Disabling DAILY_ATTENDANCE_ENABLED blocks writes (403) but preserves GET history/reports/my
    settingsRows = [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "DAILY_ATTENDANCE_ENABLED", value: "false" },
      { key: "PROJECT_ATTENDANCE_ENABLED", value: "true" },
    ];
    const disabledWrite = await apiFetch(baseUrl, "/api/attendance/daily", {
      method: "POST",
      token: tokens.admin,
      body: { subjectId: "sub-7", date: "2026-12-18", records: [{ studentId: "stu-2", status: "PRESENT" }] },
    });
    assert.equal(disabledWrite.status, 403);
    assert.equal((await apiFetch(baseUrl, "/api/attendance/history", { token: tokens.admin })).status, 200);

    // 9. Un-truncated history pagination (> 300 rows)
    const manyRows = Array.from({ length: 350 }, (_, idx) => ({
      ...dailyRecords[0],
      id: `bulk-${idx}`,
      date: new Date("2026-12-01T00:00:00+05:30"),
    }));
    prisma.attendanceRecord.findMany = async () => manyRows;
    prisma.projectAttendance.findMany = async () => [];
    const histRes = await apiFetch(baseUrl, "/api/attendance/history?page=1&limit=25", { token: tokens.admin });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.total, 350);
    assert.equal(histRes.data.totalPages, 14);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    prisma.user.findUnique = originals.userFindUnique;
    prisma.student.findUnique = originals.studentFindUnique;
    prisma.student.findMany = originals.studentFindMany;
    prisma.faculty.findUnique = originals.facultyFindUnique;
    prisma.facultySubject.findUnique = originals.facSubFindUnique;
    prisma.facultySubject.findMany = originals.facSubFindMany;
    prisma.mentor.findUnique = originals.mentorFindUnique;
    prisma.subject.findUnique = originals.subjectFindUnique;
    prisma.semester.findUnique = originals.semesterFindUnique;
    prisma.project.findUnique = originals.projectFindUnique;
    prisma.project.findFirst = originals.projectFindFirst;
    prisma.project.findMany = originals.projectFindMany;
    prisma.projectMember.findMany = originals.projectMemberFindMany;
    prisma.presentation.findUnique = originals.presentationFindUnique;
    prisma.presentation.findMany = originals.presentationFindMany;
    prisma.meeting.findUnique = originals.meetingFindUnique;
    prisma.meeting.findMany = originals.meetingFindMany;
    prisma.attendanceRecord.findMany = originals.attFindMany;
    prisma.attendanceRecord.findFirst = originals.attFindFirst;
    prisma.projectAttendance.findMany = originals.projAttFindMany;
    prisma.projectAttendance.findFirst = originals.projAttFindFirst;
    prisma.activityLog.findMany = originals.activityFindMany;
    prisma.activityLog.create = originals.activityCreate;
    prisma.systemSetting.findMany = originals.settingFindMany;
    prisma.$transaction = originals.tx;
  }
});

test("Idea Submission & Dashboard Parity: Per-project subject eligibility matches backend submitProjectIdea rule", async () => {
  const originals = {
    projectFindUnique: prisma.project.findUnique,
    projectFindMany: prisma.project.findMany,
    settingFindMany: prisma.systemSetting.findMany,
    attFindMany: prisma.attendanceRecord.findMany,
    projAttFindMany: prisma.projectAttendance.findMany,
    studentFindUnique: prisma.student.findUnique,
    subjectFindMany: prisma.subject.findMany,
  };

  try {
    prisma.systemSetting.findMany = async () => [
      { key: "ATTENDANCE_ENABLED", value: "true" },
      { key: "DAILY_ATTENDANCE_ENABLED", value: "true" },
      { key: "MIN_ATTENDANCE_FOR_IDEA", value: "75" },
      { key: "ATTENDANCE_LEAVE_POLICY", value: "EXCLUDE" },
    ];
    prisma.student.findUnique = async () => ({
      id: "stu-1",
      name: "Alice",
      enrollmentNumber: "EN01",
      academicYearId: "ay-26",
      semesterId: "sem-7",
    });
    prisma.subject.findMany = async () => [
      { id: "sub-other", code: "CS101", name: "Math" },
      { id: "sub-proj", code: "CS701", name: "Capstone" },
    ];
    // Student has 40% in sub-other, 85% in sub-proj (the project's actual subject!)
    const allRecs = [
      { id: "a1", studentId: "stu-1", subjectId: "sub-other", date: new Date(), status: "ABSENT", subject: { id: "sub-other", code: "CS101", name: "Math" } },
      { id: "a2", studentId: "stu-1", subjectId: "sub-proj", date: new Date(), status: "PRESENT", subject: { id: "sub-proj", code: "CS701", name: "Capstone" } },
    ];
    prisma.attendanceRecord.findMany = async ({ where }) => {
      if (where?.subjectId) return allRecs.filter((r) => r.subjectId === where.subjectId);
      return allRecs;
    };
    prisma.projectAttendance.findMany = async () => [];
    prisma.project.findMany = async () => [
      { id: "proj-1", title: "SAPMS", subjectId: "sub-proj", subject: { id: "sub-proj", code: "CS701", name: "Capstone" } },
    ];
    prisma.project.findUnique = async () => ({
      id: "proj-1",
      subjectId: "sub-proj",
      status: "PLANNING",
      members: [{ studentId: "stu-1" }],
      faculty: null,
      mentor: null,
    });

    const { getMyAttendance } = require("../src/controllers/attendance.controller");
    const myRes = await invokeController(getMyAttendance, {
      user: { id: "stu-1", role: "STUDENT" },
      query: {},
    });
    assert.equal(myRes.err, null);
    assert.equal(myRes.res.body.eligibility.isEligibleForIdea, true); // matches CS701 (100% >= 75%)!

    // Also verify when CS701 drops below 75%, BOTH /my AND submitProjectIdea block
    allRecs[1].status = "ABSENT";
    const myBlocked = await invokeController(getMyAttendance, {
      user: { id: "stu-1", role: "STUDENT" },
      query: {},
    });
    assert.equal(myBlocked.res.body.eligibility.isEligibleForIdea, false);

    const ideaRes = await invokeController(submitProjectIdea, {
      user: { id: "stu-1", role: "STUDENT" },
      params: { projectId: "proj-1" },
      body: { title: "Blocked Idea", abstract: "Test" },
    });
    assert.equal(ideaRes.res.statusCode, 403);
    assert.match(ideaRes.res.body.message, /75%/);
  } finally {
    prisma.project.findUnique = originals.projectFindUnique;
    prisma.project.findMany = originals.projectFindMany;
    prisma.systemSetting.findMany = originals.settingFindMany;
    prisma.attendanceRecord.findMany = originals.attFindMany;
    prisma.projectAttendance.findMany = originals.projAttFindMany;
    prisma.student.findUnique = originals.studentFindUnique;
    prisma.subject.findMany = originals.subjectFindMany;
  }
});
