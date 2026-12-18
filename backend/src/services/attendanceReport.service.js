const prisma = require("../config/prisma");
const { scopeProjectWhere } = require("./access.service");
const {
  DEFAULT_TIMEZONE,
  ATTENDANCE_TYPE_LABELS,
  parseIstDateWindow,
  parseIstMonthWindow,
  formatIstDate,
  formatIstDateTime,
  computeAttendanceStats,
  loadAttendanceSettings,
  normalizeAttendanceStatus,
} = require("../utils/attendanceUtils");

const pctStr = (v) => (v === null || v === undefined ? "No Records" : `${v}%`);

/**
 * Resolve role-scoped filters for daily and project attendance queries so
 * callers only ever report on cohorts/subjects/projects they may access.
 */
async function buildScopedFilters(user, filters = {}) {
  const { role, id: userId } = user;
  let allowedSubjectIds = null;
  let projectScope = {};
  let forcedStudentId = filters.studentId || null;
  let mentorMeetingsOnly = false;

  if (role === "STUDENT") {
    forcedStudentId = userId;
    projectScope = await scopeProjectWhere(user);
  } else if (role === "FACULTY") {
    const faculty = await prisma.faculty.findUnique({
      where: { userId },
      include: { subjects: { select: { subjectId: true } } },
    });
    allowedSubjectIds = (faculty?.subjects || []).map((s) => s.subjectId);
    projectScope = await scopeProjectWhere(user);
  } else if (role === "MENTOR") {
    allowedSubjectIds = []; // Mentors cannot access daily subject attendance reports
    mentorMeetingsOnly = true;
    projectScope = await scopeProjectWhere(user);
  }

  // Build daily where clause
  const dailyWhere = {};
  if (forcedStudentId) dailyWhere.studentId = forcedStudentId;

  if (role === "MENTOR") {
    dailyWhere.id = "__none__";
  } else if (filters.subjectId) {
    if (allowedSubjectIds && !allowedSubjectIds.includes(filters.subjectId)) {
      dailyWhere.id = "__none__";
    } else {
      dailyWhere.subjectId = filters.subjectId;
    }
  } else if (allowedSubjectIds) {
    dailyWhere.subjectId = { in: allowedSubjectIds.length ? allowedSubjectIds : ["__none__"] };
  }

  const subjectFilter = {};
  if (filters.academicYearId) subjectFilter.academicYearId = filters.academicYearId;
  if (filters.semesterId) subjectFilter.semesterId = filters.semesterId;
  if (Object.keys(subjectFilter).length) {
    dailyWhere.subject = subjectFilter;
  }

  // Date / Month range for daily
  const dateFilter = {};
  if (filters.month) {
    const mw = parseIstMonthWindow(filters.month);
    if (mw) {
      dateFilter.gte = mw.start;
      dateFilter.lt = mw.end;
    }
  } else {
    if (filters.startDate) {
      const w = parseIstDateWindow(filters.startDate);
      if (w) dateFilter.gte = w.dayStart;
    }
    if (filters.endDate) {
      const w = parseIstDateWindow(filters.endDate);
      if (w) dateFilter.lt = w.dayEnd;
    }
  }
  if (Object.keys(dateFilter).length) dailyWhere.date = dateFilter;

  // Build project attendance where clause
  const projectWhere = {
    project: projectScope,
  };
  if (forcedStudentId) projectWhere.studentId = forcedStudentId;
  if (filters.projectId) projectWhere.projectId = filters.projectId;
  if (filters.subjectId) projectWhere.subjectId = filters.subjectId;
  if (Object.keys(subjectFilter).length) projectWhere.subject = subjectFilter;
  if (mentorMeetingsOnly) {
    projectWhere.attendanceType = "MENTOR_MEETING";
  } else if (filters.attendanceType && filters.attendanceType !== "ALL") {
    projectWhere.attendanceType = filters.attendanceType;
  }
  if (Object.keys(dateFilter).length) projectWhere.sessionAt = dateFilter;

  return { dailyWhere, projectWhere, forcedStudentId };
}

function buildSubtitle(filters = {}) {
  const parts = [`Time Zone: ${DEFAULT_TIMEZONE}`];
  if (filters.month) parts.push(`Month: ${filters.month}`);
  if (filters.startDate || filters.endDate) {
    parts.push(`Range: ${filters.startDate || "Start"} to ${filters.endDate || "Now"}`);
  }
  return parts.join("  ·  ");
}

async function generateAttendanceReport(reportType, user, filters = {}) {
  const type = String(reportType || "daily").toLowerCase();
  const cfg = await loadAttendanceSettings(prisma);
  const leavePolicy = cfg.ATTENDANCE_LEAVE_POLICY;
  const { dailyWhere, projectWhere, forcedStudentId } = await buildScopedFilters(user, filters);
  const subtitle = buildSubtitle(filters);

  // If projectId filter is specified on daily report and caller didn't filter out daily, scope students to project members
  if (filters.projectId && type === "daily") {
    const members = await prisma.projectMember.findMany({
      where: { projectId: filters.projectId },
      select: { studentId: true },
    });
    const ids = members.map((m) => m.studentId);
    if (!forcedStudentId) {
      dailyWhere.studentId = { in: ids.length ? ids : ["__none__"] };
    }
  }

  // 1. Daily attendance report
  if (type === "daily") {
    const records = await prisma.attendanceRecord.findMany({
      where: dailyWhere,
      include: {
        student: { select: { id: true, name: true, enrollmentNumber: true } },
        subject: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { name: true } },
      },
      orderBy: [{ date: "desc" }, { student: { enrollmentNumber: "asc" } }],
      take: 2000,
    });

    const stats = computeAttendanceStats(records, leavePolicy);
    return {
      title: "Daily Attendance Report",
      subtitle,
      columns: [
        { key: "date", label: "Date (IST)", width: 16 },
        { key: "enrollment", label: "Enrollment No", width: 18 },
        { key: "student", label: "Student Name", width: 26 },
        { key: "subject", label: "Subject", width: 26 },
        { key: "status", label: "Status", width: 14 },
        { key: "remarks", label: "Remarks", width: 24 },
        { key: "recordedBy", label: "Recorded By", width: 20 },
      ],
      rows: records.map((r) => ({
        date: formatIstDate(r.date),
        enrollment: r.student?.enrollmentNumber || "—",
        student: r.student?.name || "—",
        subject: r.subject ? `${r.subject.code} - ${r.subject.name}` : "—",
        status: normalizeAttendanceStatus(r.status, r.isPresent),
        remarks: r.remarks || "—",
        recordedBy: r.recordedBy?.name || "—",
      })),
      summary: [
        { label: "Marked sessions", value: stats.markedSessions },
        { label: "Present", value: stats.presentCount },
        { label: "Absent", value: stats.absentCount },
        { label: "Leave", value: stats.leaveCount },
        { label: "Attendance %", value: pctStr(stats.percentage) },
      ],
    };
  }

  // 2. Monthly attendance report (per student daily rollup for month or range)
  if (type === "monthly") {
    const records = await prisma.attendanceRecord.findMany({
      where: dailyWhere,
      include: {
        student: { select: { id: true, name: true, enrollmentNumber: true } },
        subject: { select: { id: true, name: true, code: true } },
      },
      take: 5000,
    });

    const byStudentSubject = new Map();
    for (const r of records) {
      const k = `${r.studentId}:${r.subjectId}`;
      if (!byStudentSubject.has(k)) {
        byStudentSubject.set(k, {
          student: r.student,
          subject: r.subject,
          records: [],
        });
      }
      byStudentSubject.get(k).records.push(r);
    }

    const rows = Array.from(byStudentSubject.values()).map((entry) => {
      const st = computeAttendanceStats(entry.records, leavePolicy);
      return {
        enrollment: entry.student?.enrollmentNumber || "—",
        student: entry.student?.name || "—",
        subject: entry.subject ? `${entry.subject.code} - ${entry.subject.name}` : "—",
        total: st.markedSessions,
        present: st.presentCount,
        absent: st.absentCount,
        leave: st.leaveCount,
        percentage: pctStr(st.percentage),
      };
    });

    const overall = computeAttendanceStats(records, leavePolicy);
    return {
      title: "Monthly Attendance Report",
      subtitle,
      columns: [
        { key: "enrollment", label: "Enrollment No", width: 18 },
        { key: "student", label: "Student", width: 26 },
        { key: "subject", label: "Subject", width: 26 },
        { key: "total", label: "Sessions", width: 10 },
        { key: "present", label: "Present", width: 10 },
        { key: "absent", label: "Absent", width: 10 },
        { key: "leave", label: "Leave", width: 10 },
        { key: "percentage", label: "Attendance %", width: 14 },
      ],
      rows,
      summary: [
        { label: "Total entries", value: overall.markedSessions },
        { label: "Overall %", value: pctStr(overall.percentage) },
        { label: "Leave policy", value: leavePolicy },
      ],
    };
  }

  // 3. Subject-wise report
  if (type === "subject") {
    const records = await prisma.attendanceRecord.findMany({
      where: dailyWhere,
      include: { subject: { select: { id: true, name: true, code: true } } },
      take: 10000,
    });

    const bySubject = new Map();
    for (const r of records) {
      if (!bySubject.has(r.subjectId)) {
        bySubject.set(r.subjectId, { subject: r.subject, records: [], students: new Set() });
      }
      const bucket = bySubject.get(r.subjectId);
      bucket.records.push(r);
      bucket.students.add(r.studentId);
    }

    const rows = Array.from(bySubject.values()).map((b) => {
      const st = computeAttendanceStats(b.records, leavePolicy);
      return {
        code: b.subject?.code || "—",
        subject: b.subject?.name || "—",
        students: b.students.size,
        sessions: st.markedSessions,
        present: st.presentCount,
        absent: st.absentCount,
        leave: st.leaveCount,
        percentage: pctStr(st.percentage),
      };
    });

    return {
      title: "Subject-Wise Attendance Report",
      subtitle,
      columns: [
        { key: "code", label: "Code", width: 14 },
        { key: "subject", label: "Subject Name", width: 32 },
        { key: "students", label: "Students", width: 12 },
        { key: "sessions", label: "Marked", width: 12 },
        { key: "present", label: "Present", width: 12 },
        { key: "absent", label: "Absent", width: 12 },
        { key: "leave", label: "Leave", width: 12 },
        { key: "percentage", label: "Avg %", width: 14 },
      ],
      rows,
      summary: [{ label: "Subjects reported", value: rows.length }],
    };
  }

  // 4. Individual student report (combines daily and project rows transparently in separate type column)
  if (type === "student") {
    const [daily, project] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where: dailyWhere,
        include: {
          student: { select: { name: true, enrollmentNumber: true } },
          subject: { select: { name: true, code: true } },
        },
        orderBy: { date: "desc" },
        take: 1000,
      }),
      prisma.projectAttendance.findMany({
        where: projectWhere,
        include: {
          student: { select: { name: true, enrollmentNumber: true } },
          subject: { select: { name: true, code: true } },
          project: { select: { title: true } },
          presentation: { select: { title: true } },
          meeting: { select: { title: true } },
        },
        orderBy: { sessionAt: "desc" },
        take: 1000,
      }),
    ]);

    const dailyStats = computeAttendanceStats(daily, leavePolicy);
    const projectStats = computeAttendanceStats(project, leavePolicy);

    const rows = [
      ...daily.map((r) => ({
        sortAt: new Date(r.date).getTime(),
        dateTime: formatIstDate(r.date),
        enrollment: r.student?.enrollmentNumber || "—",
        student: r.student?.name || "—",
        category: "Daily Attendance",
        context: r.subject ? `${r.subject.code} - ${r.subject.name}` : "—",
        status: normalizeAttendanceStatus(r.status, r.isPresent),
        remarks: r.remarks || "—",
      })),
      ...project.map((r) => ({
        sortAt: new Date(r.sessionAt).getTime(),
        dateTime: formatIstDateTime(r.sessionAt, r.timeZone || DEFAULT_TIMEZONE),
        enrollment: r.student?.enrollmentNumber || "—",
        student: r.student?.name || "—",
        category: ATTENDANCE_TYPE_LABELS[r.attendanceType] || r.attendanceType,
        context: `${r.project?.title || "Project"} — ${r.presentation?.title || r.meeting?.title || "Session"}`,
        status: normalizeAttendanceStatus(r.status, false),
        remarks: r.remarks || "—",
      })),
    ]
      .sort((a, b) => b.sortAt - a.sortAt)
      .map(({ sortAt, ...rest }) => rest);

    return {
      title: "Individual Student Attendance Report",
      subtitle,
      columns: [
        { key: "dateTime", label: "Date / Time (IST)", width: 22 },
        { key: "enrollment", label: "Enrollment No", width: 16 },
        { key: "student", label: "Student", width: 22 },
        { key: "category", label: "Attendance Type", width: 18 },
        { key: "context", label: "Subject / Project Session", width: 32 },
        { key: "status", label: "Status", width: 14 },
        { key: "remarks", label: "Remarks", width: 22 },
      ],
      rows,
      summary: [
        { label: "Daily %", value: pctStr(dailyStats.percentage) },
        { label: "Daily Marked", value: dailyStats.markedSessions },
        { label: "Project %", value: pctStr(projectStats.percentage) },
        { label: "Project Marked", value: projectStats.markedSessions },
      ],
    };
  }

  // 5. Project-wise / 6. Review-wise / 7. Meeting attendance reports
  const scopedProjectWhere = { ...projectWhere };
  let title = "Project-Wise Attendance Report";
  if (type === "review") {
    title = "Review-Wise Attendance Report";
    if (!filters.attendanceType || filters.attendanceType === "ALL") {
      scopedProjectWhere.attendanceType = { in: ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"] };
    }
  } else if (type === "meeting") {
    title = "Meeting Attendance Report";
    if (!filters.attendanceType || filters.attendanceType === "ALL") {
      scopedProjectWhere.attendanceType = mentorMeetingsOnly
        ? "MENTOR_MEETING"
        : { in: ["MENTOR_MEETING", "FACULTY_MEETING"] };
    }
  }

  const projectRows = await prisma.projectAttendance.findMany({
    where: scopedProjectWhere,
    include: {
      student: { select: { name: true, enrollmentNumber: true } },
      project: { select: { title: true } },
      subject: { select: { code: true, name: true } },
      presentation: { select: { title: true } },
      meeting: { select: { title: true } },
      recordedBy: { select: { name: true } },
    },
    orderBy: [{ sessionAt: "desc" }, { student: { enrollmentNumber: "asc" } }],
    take: 2000,
  });

  const stats = computeAttendanceStats(projectRows, leavePolicy);

  return {
    title,
    subtitle,
    columns: [
      { key: "sessionAt", label: "Session Date & Time (IST)", width: 22 },
      { key: "type", label: "Session Type", width: 16 },
      { key: "project", label: "Project", width: 26 },
      { key: "event", label: "Scheduled Review / Meeting", width: 24 },
      { key: "enrollment", label: "Enrollment No", width: 16 },
      { key: "student", label: "Student", width: 22 },
      { key: "status", label: "Status", width: 13 },
      { key: "remarks", label: "Remarks", width: 18 },
      { key: "recordedBy", label: "Recorded By", width: 16 },
    ],
    rows: projectRows.map((r) => ({
      sessionAt: formatIstDateTime(r.sessionAt, r.timeZone || DEFAULT_TIMEZONE),
      type: ATTENDANCE_TYPE_LABELS[r.attendanceType] || r.attendanceType,
      project: r.project?.title || "—",
      event: r.presentation?.title || r.meeting?.title || "Session",
      enrollment: r.student?.enrollmentNumber || "—",
      student: r.student?.name || "—",
      status: normalizeAttendanceStatus(r.status, false),
      remarks: r.remarks || "—",
      recordedBy: r.recordedBy?.name || "—",
    })),
    summary: [
      { label: "Marked records", value: stats.markedSessions },
      { label: "Present", value: stats.presentCount },
      { label: "Absent", value: stats.absentCount },
      { label: "Leave", value: stats.leaveCount },
      { label: "Attendance %", value: pctStr(stats.percentage) },
    ],
  };
}

module.exports = {
  generateAttendanceReport,
  buildScopedFilters,
};
