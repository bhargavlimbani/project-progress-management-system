const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const { logActivity } = require("../services/activityLog.service");
const { getAccessibleProject, scopeProjectWhere, facultyOf } = require("../services/access.service");
const { dispatchMultiChannel, getManualWhatsAppShareUrl } = require("../services/channelNotification.service");
const { generateAttendanceReport } = require("../services/attendanceReport.service");
const { toXlsx, toCsv, toPdf, CONTENT_TYPES } = require("../services/export.service");
const { parsePagination } = require("../utils/pagination");
const {
  DEFAULT_TIMEZONE,
  VALID_ATTENDANCE_STATUSES,
  PROJECT_ATTENDANCE_TYPES,
  ATTENDANCE_TYPE_LABELS,
  formatIstDateKey,
  formatIstDateTime,
  formatIstDate,
  parseIstDateWindow,
  normalizeAttendanceStatus,
  statusToLegacyBoolean,
  computeAttendanceStats,
  loadAttendanceSettings,
} = require("../utils/attendanceUtils");

/**
 * Verify whether the caller may read/mark daily attendance for a given subject.
 */
async function verifySubjectAttendanceAccess(user, subjectId) {
  const subject = await prisma.subject.findUnique({
    where: { id: subjectId },
    include: { academicYear: true, semester: true },
  });
  if (!subject) throw ApiError.notFound("Subject not found.");

  if (user.role === "ADMIN") return subject;

  if (user.role === "FACULTY") {
    const faculty = await facultyOf(user);
    if (!faculty) throw ApiError.forbidden("Faculty profile not found.");
    const assignment = await prisma.facultySubject.findUnique({
      where: { facultyId_subjectId: { facultyId: faculty.id, subjectId } },
    });
    if (!assignment) {
      throw ApiError.forbidden("You are only authorized to manage daily attendance for your assigned subjects.");
    }
    return subject;
  }

  throw ApiError.forbidden("Only administrators and assigned faculty can manage subject daily attendance.");
}

/**
 * Resolve & authorize a scheduled event (Presentation or Meeting) for project attendance.
 */
async function resolveAuthorizedProjectEvent(user, { scheduledEventId, attendanceType }) {
  if (!scheduledEventId || !attendanceType) {
    throw ApiError.badRequest("scheduledEventId and attendanceType are required.");
  }
  if (!PROJECT_ATTENDANCE_TYPES.includes(attendanceType)) {
    throw ApiError.badRequest(`Invalid project attendanceType: ${attendanceType}`);
  }

  const isReviewType = ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(attendanceType);
  const isMentorMeeting = attendanceType === "MENTOR_MEETING";
  const isFacultyMeeting = attendanceType === "FACULTY_MEETING";

  if (user.role === "STUDENT") {
    throw ApiError.forbidden("Students cannot mark project attendance.");
  }
  if (user.role === "MENTOR" && !isMentorMeeting) {
    throw ApiError.forbidden("Mentors can only manage attendance for their assigned project meetings.");
  }
  if (user.role === "FACULTY" && isMentorMeeting) {
    throw ApiError.forbidden("Mentor meeting attendance must be recorded by the assigned mentor or an administrator.");
  }

  let eventRecord = null;
  let projectId = null;

  if (isReviewType) {
    eventRecord = await prisma.presentation.findUnique({
      where: { id: scheduledEventId },
      select: { id: true, projectId: true, title: true, scheduledAt: true, timeZone: true, venue: true, type: true },
    });
    if (!eventRecord) throw ApiError.notFound("Scheduled presentation/review not found.");
    projectId = eventRecord.projectId;
  } else {
    eventRecord = await prisma.meeting.findUnique({
      where: { id: scheduledEventId },
      select: {
        id: true,
        projectId: true,
        mentorId: true,
        facultyId: true,
        title: true,
        scheduledAt: true,
        timeZone: true,
        venue: true,
        meetLink: true,
        status: true,
      },
    });
    if (!eventRecord) throw ApiError.notFound("Scheduled meeting not found.");
    if (eventRecord.status === "CANCELLED") {
      throw ApiError.badRequest("Cannot record attendance for a cancelled meeting.");
    }
    projectId = eventRecord.projectId;
  }

  const project = await getAccessibleProject(user, projectId, {
    subject: { include: { academicYear: true, semester: true } },
    members: {
      include: {
        student: {
          select: { id: true, name: true, enrollmentNumber: true, email: true, mobile: true, whatsappConsent: true, isActive: true },
        },
      },
      orderBy: { isLead: "desc" },
    },
  });
  if (!project) {
    throw ApiError.forbidden("You are not authorized to manage attendance for this project event.");
  }

  return {
    eventRecord,
    project,
    isReviewType,
    isFacultyMeeting,
    isMentorMeeting,
  };
}

/**
 * Infer default AttendanceType label for a Presentation record.
 */
function inferReviewTypeFromPresentation(pres) {
  const title = String(pres?.title || "").toLowerCase();
  if (pres?.type === "FINAL" || /final/i.test(title)) return "FINAL_REVIEW";
  if (/review\s*2|r2|\bii\b/i.test(title)) return "REVIEW_2";
  if (/review\s*1|r1|\bi\b/i.test(title)) return "REVIEW_1";
  return "REVIEW_1";
}

/**
 * Backwards-compatible GET /api/attendance:
 * Returns daily attendance records strictly scoped to the caller's role.
 */
const getAttendance = asyncHandler(async (req, res) => {
  const { subjectId, studentId, date, startDate, endDate, status } = req.query;
  const where = {};

  if (req.user.role === "STUDENT") {
    where.studentId = req.user.id;
  } else if (req.user.role === "FACULTY") {
    const faculty = await facultyOf(req.user);
    const subs = faculty
      ? await prisma.facultySubject.findMany({ where: { facultyId: faculty.id }, select: { subjectId: true } })
      : [];
    const allowedIds = subs.map((s) => s.subjectId);
    if (subjectId) {
      if (!allowedIds.includes(subjectId)) {
        throw ApiError.forbidden("You can only view attendance for your assigned subjects.");
      }
      where.subjectId = subjectId;
    } else {
      where.subjectId = { in: allowedIds.length ? allowedIds : ["__none__"] };
    }
    if (studentId) where.studentId = studentId;
  } else if (req.user.role === "MENTOR") {
    // Mentors do not view cohort-wide daily subject roll calls
    return res.json([]);
  } else {
    if (subjectId) where.subjectId = subjectId;
    if (studentId) where.studentId = studentId;
  }

  if (status && VALID_ATTENDANCE_STATUSES.includes(String(status).toUpperCase())) {
    where.status = String(status).toUpperCase();
  }

  if (date) {
    const w = parseIstDateWindow(date);
    if (w) where.date = { gte: w.dayStart, lt: w.dayEnd };
  } else if (startDate || endDate) {
    const range = {};
    if (startDate) {
      const w = parseIstDateWindow(startDate);
      if (w) range.gte = w.dayStart;
    }
    if (endDate) {
      const w = parseIstDateWindow(endDate);
      if (w) range.lt = w.dayEnd;
    }
    if (Object.keys(range).length) where.date = range;
  }

  const records = await prisma.attendanceRecord.findMany({
    where,
    include: {
      student: { select: { id: true, name: true, enrollmentNumber: true, email: true } },
      subject: { select: { id: true, name: true, code: true } },
      recordedBy: { select: { id: true, name: true } },
    },
    orderBy: [{ date: "desc" }, { student: { enrollmentNumber: "asc" } }],
  });

  res.json(records);
});

/**
 * GET /api/attendance/daily?subjectId=...&date=YYYY-MM-DD&search=...
 * Loads subject students defaulting unsaved rows to NOT_MARKED (never auto-Present).
 */
const getDailySheet = asyncHandler(async (req, res) => {
  const { subjectId, date, search } = req.query;
  if (!subjectId) throw ApiError.badRequest("subjectId is required.");

  const subject = await verifySubjectAttendanceAccess(req.user, subjectId);
  const dateWin = parseIstDateWindow(date || new Date());
  if (!dateWin) throw ApiError.badRequest("Invalid attendance date.");

  const studentWhere = {
    semesterId: subject.semesterId,
    academicYearId: subject.academicYearId,
    isActive: true,
    ...(search?.trim() && {
      OR: [
        { name: { contains: search.trim(), mode: "insensitive" } },
        { enrollmentNumber: { contains: search.trim(), mode: "insensitive" } },
      ],
    }),
  };

  const [students, existingRecords] = await Promise.all([
    prisma.student.findMany({
      where: studentWhere,
      select: { id: true, name: true, enrollmentNumber: true, email: true, mobile: true, whatsappConsent: true },
      orderBy: { enrollmentNumber: "asc" },
    }),
    prisma.attendanceRecord.findMany({
      where: {
        subjectId,
        date: { gte: dateWin.dayStart, lt: dateWin.dayEnd },
      },
      include: {
        recordedBy: { select: { name: true } },
      },
    }),
  ]);

  const byStudent = new Map(existingRecords.map((r) => [r.studentId, r]));
  const rows = students.map((s) => {
    const existing = byStudent.get(s.id);
    const status = existing ? normalizeAttendanceStatus(existing.status, existing.isPresent) : "NOT_MARKED";
    return {
      student: s,
      studentId: s.id,
      status,
      isPresent: status === "PRESENT",
      remarks: existing?.remarks || "",
      saved: Boolean(existing && status !== "NOT_MARKED"),
      updatedAt: existing?.updatedAt || null,
      recordedByName: existing?.recordedBy?.name || null,
    };
  });

  const savedCount = rows.filter((r) => r.saved).length;

  res.json({
    subject: {
      id: subject.id,
      name: subject.name,
      code: subject.code,
      academicYearId: subject.academicYearId,
      academicYearLabel: subject.academicYear?.label,
      semesterId: subject.semesterId,
      semesterNumber: subject.semester?.number,
    },
    date: dateWin.ymd,
    timeZone: DEFAULT_TIMEZONE,
    hasSavedRecords: savedCount > 0,
    savedCount,
    students: rows,
  });
});

/**
 * POST /api/attendance (also /api/attendance/daily)
 * Saves/updates daily roll-call with NOT_MARKED default, overwrite guard, audit diff log,
 * and optional duplicate-safe absence/low-attendance notifications.
 */
const recordAttendance = asyncHandler(async (req, res) => {
  const { subjectId, date, records, overwriteConfirmed = false } = req.body;

  if (!subjectId || !date || !Array.isArray(records) || records.length === 0) {
    throw ApiError.badRequest("subjectId, date, and non-empty records array are required.");
  }

  const subject = await verifySubjectAttendanceAccess(req.user, subjectId);
  const dateWin = parseIstDateWindow(date);
  if (!dateWin) throw ApiError.badRequest("Invalid date format. Expected YYYY-MM-DD.");

  // Validate all submitted studentIds belong to the subject's active cohort (or already have a record)
  const submittedIds = [...new Set(records.map((r) => r.studentId).filter(Boolean))];
  const validStudents = await prisma.student.findMany({
    where: {
      id: { in: submittedIds },
      semesterId: subject.semesterId,
      academicYearId: subject.academicYearId,
    },
    select: {
      id: true,
      name: true,
      enrollmentNumber: true,
      email: true,
      mobile: true,
      whatsappConsent: true,
      isActive: true,
    },
  });
  const studentMap = new Map(validStudents.map((s) => [s.id, s]));

  for (const sid of submittedIds) {
    if (!studentMap.has(sid)) {
      throw ApiError.badRequest(`Student ${sid} is not enrolled in subject ${subject.code}.`);
    }
  }

  const existingRecords = await prisma.attendanceRecord.findMany({
    where: {
      subjectId,
      date: { gte: dateWin.dayStart, lt: dateWin.dayEnd },
    },
  });
  const existingMap = new Map(existingRecords.map((r) => [r.studentId, r]));

  const changes = [];
  for (const r of records) {
    const nextStatus = normalizeAttendanceStatus(r.status, r.isPresent);
    const nextRemarks = r.remarks ? String(r.remarks).trim() : null;
    const prev = existingMap.get(r.studentId);
    const prevStatus = prev ? normalizeAttendanceStatus(prev.status, prev.isPresent) : "NOT_MARKED";
    const prevRemarks = prev?.remarks || null;

    if (prev && prevStatus !== "NOT_MARKED" && (prevStatus !== nextStatus || prevRemarks !== nextRemarks)) {
      changes.push({
        studentId: r.studentId,
        studentName: studentMap.get(r.studentId)?.name,
        enrollmentNumber: studentMap.get(r.studentId)?.enrollmentNumber,
        fromStatus: prevStatus,
        toStatus: nextStatus,
        fromRemarks: prevRemarks,
        toRemarks: nextRemarks,
      });
    }
  }

  if (changes.length > 0 && overwriteConfirmed !== true) {
    return res.status(409).json({
      message: `Attendance has already been saved for ${dateWin.ymd} (${changes.length} change${changes.length === 1 ? "" : "s"} would overwrite saved entries). Please confirm to update.`,
      requiresOverwriteConfirmation: true,
      conflictCount: changes.length,
    });
  }

  const saved = await prisma.$transaction(async (tx) => {
    const results = [];
    for (const r of records) {
      const nextStatus = normalizeAttendanceStatus(r.status, r.isPresent);
      const nextRemarks = r.remarks ? String(r.remarks).trim() : null;
      const prev = existingMap.get(r.studentId);

      let rec;
      if (prev) {
        rec = await tx.attendanceRecord.update({
          where: { id: prev.id },
          data: {
            status: nextStatus,
            isPresent: statusToLegacyBoolean(nextStatus),
            attendanceType: "DAILY",
            remarks: nextRemarks,
            recordedById: req.user.id,
            recordedByRole: req.user.role,
          },
        });
      } else {
        rec = await tx.attendanceRecord.upsert({
          where: {
            studentId_subjectId_date: {
              studentId: r.studentId,
              subjectId,
              date: dateWin.dayStart,
            },
          },
          create: {
            studentId: r.studentId,
            subjectId,
            date: dateWin.dayStart,
            status: nextStatus,
            isPresent: statusToLegacyBoolean(nextStatus),
            attendanceType: "DAILY",
            remarks: nextRemarks,
            recordedById: req.user.id,
            recordedByRole: req.user.role,
          },
          update: {
            status: nextStatus,
            isPresent: statusToLegacyBoolean(nextStatus),
            attendanceType: "DAILY",
            remarks: nextRemarks,
            recordedById: req.user.id,
            recordedByRole: req.user.role,
          },
        });
      }
      results.push(rec);
    }
    return results;
  });

  await logActivity({
    userId: req.user.id,
    action: changes.length > 0 ? "ATTENDANCE_CORRECTED" : "ATTENDANCE_RECORDED",
    entityType: "AttendanceRecord",
    entityId: subjectId,
    metadata: {
      subjectId,
      subjectCode: subject.code,
      subjectName: subject.name,
      date: dateWin.ymd,
      timeZone: DEFAULT_TIMEZONE,
      totalRecords: saved.length,
      correctionCount: changes.length,
      changes: changes.slice(0, 50),
    },
  });

  // Optional duplicate-safe attendance notifications
  const cfg = await loadAttendanceSettings(prisma);
  if (cfg.ATTENDANCE_NOTIFY_ABSENT || cfg.ATTENDANCE_NOTIFY_LOW) {
    for (const rec of saved) {
      const student = studentMap.get(rec.studentId);
      if (!student || !student.isActive) continue;
      const stStatus = normalizeAttendanceStatus(rec.status, rec.isPresent);

      if (cfg.ATTENDANCE_NOTIFY_ABSENT && stStatus === "ABSENT") {
        await dispatchMultiChannel({
          dedupKey: `att-absent-${subjectId}-${dateWin.ymd}-${student.id}`,
          channels: ["IN_APP", "EMAIL"],
          recipient: { ...student, studentId: student.id, isStudent: true },
          title: `Absent Marked: ${subject.code}`,
          body: `You were marked ABSENT for ${subject.code} (${subject.name}) on ${formatIstDate(dateWin.dayStart)}.${rec.remarks ? ` Remarks: ${rec.remarks}` : ""}`,
          link: "/student/attendance",
          emailTemplate: "attendanceAlert",
          emailData: {
            subjectName: `${subject.code} - ${subject.name}`,
            dateLabel: formatIstDate(dateWin.dayStart),
            statusLabel: "ABSENT",
            alertReason: rec.remarks ? `Remarks: ${rec.remarks}` : "Please contact your faculty guide if you had prior approval.",
          },
          metadata: { notificationType: "ATTENDANCE_ALERT", subjectId, eventId: `${subjectId}:${dateWin.ymd}` },
        }).catch(() => {});
      }

      if (cfg.ATTENDANCE_NOTIFY_LOW && cfg.MIN_ATTENDANCE_FOR_IDEA > 0 && stStatus !== "NOT_MARKED") {
        const allStudentSubRecs = await prisma.attendanceRecord.findMany({
          where: { studentId: student.id, subjectId },
        });
        const stats = computeAttendanceStats(allStudentSubRecs, cfg.ATTENDANCE_LEAVE_POLICY);
        if (stats.hasRecords && stats.percentage < cfg.MIN_ATTENDANCE_FOR_IDEA) {
          await dispatchMultiChannel({
            dedupKey: `att-low-${subjectId}-${dateWin.ymd}-${student.id}`,
            channels: ["IN_APP", "EMAIL"],
            recipient: { ...student, studentId: student.id, isStudent: true },
            title: `Low Attendance Warning: ${subject.code}`,
            body: `Your daily attendance in ${subject.code} (${subject.name}) is ${stats.percentage}%, below the ${cfg.MIN_ATTENDANCE_FOR_IDEA}% requirement.`,
            link: "/student/attendance",
            emailTemplate: "attendanceAlert",
            emailData: {
              subjectName: `${subject.code} - ${subject.name}`,
              dateLabel: formatIstDate(dateWin.dayStart),
              statusLabel: `${stats.percentage}% (Below ${cfg.MIN_ATTENDANCE_FOR_IDEA}%)`,
              alertReason: `Minimum required daily attendance for idea submission is ${cfg.MIN_ATTENDANCE_FOR_IDEA}%.`,
            },
            metadata: { notificationType: "ATTENDANCE_ALERT", subjectId, eventId: `low-${subjectId}-${dateWin.ymd}` },
          }).catch(() => {});
        }
      }
    }
  }

  res.status(201).json({
    message: changes.length > 0 ? "Attendance corrected and updated." : "Attendance recorded successfully.",
    count: saved.length,
    correctedCount: changes.length,
  });
});

/**
 * GET /api/attendance/summary/:subjectId
 * Cumulative daily attendance summary for one subject (Admin / Assigned Faculty).
 */
const getAttendanceSummary = asyncHandler(async (req, res) => {
  const { subjectId } = req.params;
  await verifySubjectAttendanceAccess(req.user, subjectId);

  const [cfg, records] = await Promise.all([
    loadAttendanceSettings(prisma),
    prisma.attendanceRecord.findMany({
      where: { subjectId },
      include: {
        student: { select: { id: true, name: true, enrollmentNumber: true, mobile: true } },
      },
    }),
  ]);

  const byStudent = new Map();
  for (const r of records) {
    if (!byStudent.has(r.studentId)) {
      byStudent.set(r.studentId, { student: r.student, rows: [] });
    }
    byStudent.get(r.studentId).rows.push(r);
  }

  const summary = Array.from(byStudent.values()).map(({ student, rows }) => {
    const st = computeAttendanceStats(rows, cfg.ATTENDANCE_LEAVE_POLICY);
    return {
      student,
      totalSessions: st.markedSessions,
      presentSessions: st.presentCount,
      absentSessions: st.absentCount,
      leaveSessions: st.leaveCount,
      notMarkedSessions: st.notMarkedCount,
      hasRecords: st.hasRecords,
      percentage: st.percentage,
    };
  });

  res.json(summary);
});

const getSubjectStudents = asyncHandler(async (req, res) => {
  const { subjectId } = req.params;
  const subject = await verifySubjectAttendanceAccess(req.user, subjectId);

  const students = await prisma.student.findMany({
    where: {
      semesterId: subject.semesterId,
      academicYearId: subject.academicYearId,
      isActive: true,
    },
    select: { id: true, name: true, enrollmentNumber: true, email: true, mobile: true },
    orderBy: { enrollmentNumber: "asc" },
  });

  res.json(students);
});

/**
 * GET /api/attendance/project-events
 * Reuses scheduled Presentations & Meetings for project review/meeting attendance.
 * Allows multiple scheduled sessions on the same date.
 */
const getProjectEvents = asyncHandler(async (req, res) => {
  const { projectId, subjectId, attendanceType, date } = req.query;
  const scope = await scopeProjectWhere(req.user);

  const projectFilter = { AND: [scope] };
  if (projectId) projectFilter.AND.push({ id: projectId });
  if (subjectId) projectFilter.AND.push({ subjectId });

  const dateFilter = {};
  if (date) {
    const w = parseIstDateWindow(date);
    if (w) {
      dateFilter.gte = w.dayStart;
      dateFilter.lt = w.dayEnd;
    }
  }

  const includePresentations =
    req.user.role !== "MENTOR" &&
    (!attendanceType || ["ALL", "REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(attendanceType));
  const includeMeetings =
    !attendanceType || ["ALL", "MENTOR_MEETING", "FACULTY_MEETING"].includes(attendanceType);

  const [presentations, meetings] = await Promise.all([
    includePresentations
      ? prisma.presentation.findMany({
          where: {
            project: projectFilter,
            ...(Object.keys(dateFilter).length && { scheduledAt: dateFilter }),
          },
          include: {
            project: { select: { id: true, title: true, subjectId: true, subject: { select: { code: true, name: true } }, members: { select: { studentId: true } } } },
            attendances: { select: { attendanceType: true, status: true } },
          },
          orderBy: { scheduledAt: "desc" },
          take: 150,
        })
      : Promise.resolve([]),
    includeMeetings
      ? prisma.meeting.findMany({
          where: {
            project: projectFilter,
            status: { not: "CANCELLED" },
            ...(Object.keys(dateFilter).length && { scheduledAt: dateFilter }),
            ...(req.user.role === "MENTOR" && { mentorId: { not: null } }),
          },
          include: {
            project: { select: { id: true, title: true, subjectId: true, subject: { select: { code: true, name: true } }, members: { select: { studentId: true } } } },
            attendances: { select: { attendanceType: true, status: true } },
          },
          orderBy: { scheduledAt: "desc" },
          take: 150,
        })
      : Promise.resolve([]),
  ]);

  const events = [];

  for (const p of presentations) {
    const inferredType =
      attendanceType && ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(attendanceType)
        ? attendanceType
        : inferReviewTypeFromPresentation(p);
    const attForType = p.attendances.filter((a) => a.attendanceType === inferredType && a.status !== "NOT_MARKED");
    events.push({
      scheduledEventId: p.id,
      source: "PRESENTATION",
      attendanceType: inferredType,
      allowedTypes: ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"],
      title: p.title,
      scheduledAt: p.scheduledAt,
      sessionLabel: formatIstDateTime(p.scheduledAt, p.timeZone || DEFAULT_TIMEZONE),
      timeZone: p.timeZone || DEFAULT_TIMEZONE,
      venue: p.venue || "Campus / Panel",
      status: p.type,
      projectId: p.projectId,
      projectTitle: p.project?.title,
      subjectId: p.project?.subjectId,
      subjectLabel: p.project?.subject ? `${p.project.subject.code} - ${p.project.subject.name}` : "",
      teamSize: p.project?.members?.length || 0,
      markedCount: attForType.length,
    });
  }

  for (const m of meetings) {
    const mType = m.mentorId && (!m.facultyId || req.user.role === "MENTOR") ? "MENTOR_MEETING" : "FACULTY_MEETING";
    if (req.user.role === "FACULTY" && mType === "MENTOR_MEETING") continue;
    if (req.user.role === "MENTOR" && mType !== "MENTOR_MEETING") continue;
    if (attendanceType && attendanceType !== "ALL" && attendanceType !== mType) continue;

    const attForType = m.attendances.filter((a) => a.attendanceType === mType && a.status !== "NOT_MARKED");
    events.push({
      scheduledEventId: m.id,
      source: "MEETING",
      attendanceType: mType,
      allowedTypes: [mType],
      title: m.title,
      scheduledAt: m.scheduledAt,
      sessionLabel: formatIstDateTime(m.scheduledAt, m.timeZone || DEFAULT_TIMEZONE),
      timeZone: m.timeZone || DEFAULT_TIMEZONE,
      venue: m.venue || m.meetLink || "Online / In-Person",
      status: m.status,
      projectId: m.projectId,
      projectTitle: m.project?.title,
      subjectId: m.project?.subjectId,
      subjectLabel: m.project?.subject ? `${m.project.subject.code} - ${m.project.subject.name}` : "",
      teamSize: pCount(m.project),
      markedCount: attForType.length,
    });
  }

  events.sort((a, b) => new Date(b.scheduledAt) - new Date(a.scheduledAt));
  res.json(events);
});

function pCount(project) {
  return project?.members?.length || 0;
}

/**
 * GET /api/attendance/project-sheet?scheduledEventId=...&attendanceType=...
 * Loads ONLY the project's team members defaulting unsaved records to NOT_MARKED.
 */
const getProjectAttendanceSheet = asyncHandler(async (req, res) => {
  const { scheduledEventId, attendanceType } = req.query;
  const { eventRecord, project } = await resolveAuthorizedProjectEvent(req.user, {
    scheduledEventId,
    attendanceType,
  });

  const existing = await prisma.projectAttendance.findMany({
    where: { scheduledEventId, attendanceType },
    include: { recordedBy: { select: { name: true } } },
  });
  const byStudent = new Map(existing.map((r) => [r.studentId, r]));

  const members = (project.members || []).map((m) => {
    const rec = byStudent.get(m.studentId);
    const status = rec ? normalizeAttendanceStatus(rec.status, false) : "NOT_MARKED";
    return {
      studentId: m.studentId,
      isLead: m.isLead,
      student: m.student,
      status,
      remarks: rec?.remarks || "",
      saved: Boolean(rec && status !== "NOT_MARKED"),
      updatedAt: rec?.updatedAt || null,
      recordedByName: rec?.recordedBy?.name || null,
    };
  });

  const savedCount = members.filter((m) => m.saved).length;

  res.json({
    scheduledEventId,
    attendanceType,
    attendanceTypeLabel: ATTENDANCE_TYPE_LABELS[attendanceType] || attendanceType,
    event: {
      id: eventRecord.id,
      title: eventRecord.title,
      scheduledAt: eventRecord.scheduledAt,
      sessionLabel: formatIstDateTime(eventRecord.scheduledAt, eventRecord.timeZone || DEFAULT_TIMEZONE),
      timeZone: eventRecord.timeZone || DEFAULT_TIMEZONE,
      venue: eventRecord.venue || eventRecord.meetLink || null,
      eventStatus: eventRecord.status || eventRecord.type || null,
    },
    project: {
      id: project.id,
      title: project.title,
      subjectId: project.subjectId,
      subject: project.subject,
    },
    hasSavedRecords: savedCount > 0,
    savedCount,
    students: members,
  });
});

/**
 * POST /api/attendance/project
 * Records/updates attendance per scheduled review or meeting session with strict uniqueness
 * on (studentId, scheduledEventId, attendanceType) and overwrite protection.
 */
const recordProjectAttendance = asyncHandler(async (req, res) => {
  const { scheduledEventId, attendanceType, records, overwriteConfirmed = false } = req.body;
  if (!Array.isArray(records) || records.length === 0) {
    throw ApiError.badRequest("records array is required.");
  }

  const { eventRecord, project, isReviewType } = await resolveAuthorizedProjectEvent(req.user, {
    scheduledEventId,
    attendanceType,
  });

  const memberMap = new Map((project.members || []).map((m) => [m.studentId, m.student]));
  for (const r of records) {
    if (!memberMap.has(r.studentId)) {
      throw ApiError.forbidden(`Student ${r.studentId} does not belong to project "${project.title}".`);
    }
  }

  const existingRows = await prisma.projectAttendance.findMany({
    where: { scheduledEventId, attendanceType },
  });
  const existingMap = new Map(existingRows.map((r) => [r.studentId, r]));

  const changes = [];
  for (const r of records) {
    const nextStatus = normalizeAttendanceStatus(r.status, r.isPresent);
    const nextRemarks = r.remarks ? String(r.remarks).trim() : null;
    const prev = existingMap.get(r.studentId);
    const prevStatus = prev ? normalizeAttendanceStatus(prev.status, false) : "NOT_MARKED";
    const prevRemarks = prev?.remarks || null;

    if (prev && prevStatus !== "NOT_MARKED" && (prevStatus !== nextStatus || prevRemarks !== nextRemarks)) {
      changes.push({
        studentId: r.studentId,
        studentName: memberMap.get(r.studentId)?.name,
        enrollmentNumber: memberMap.get(r.studentId)?.enrollmentNumber,
        fromStatus: prevStatus,
        toStatus: nextStatus,
        fromRemarks: prevRemarks,
        toRemarks: nextRemarks,
      });
    }
  }

  if (changes.length > 0 && overwriteConfirmed !== true) {
    return res.status(409).json({
      message: `Session attendance was already saved (${changes.length} overwrite change${changes.length === 1 ? "" : "s"}). Confirm to update.`,
      requiresOverwriteConfirmation: true,
      conflictCount: changes.length,
    });
  }

  const saved = await prisma.$transaction(async (tx) => {
    const out = [];
    for (const r of records) {
      const nextStatus = normalizeAttendanceStatus(r.status, r.isPresent);
      const nextRemarks = r.remarks ? String(r.remarks).trim() : null;
      const rec = await tx.projectAttendance.upsert({
        where: {
          studentId_scheduledEventId_attendanceType: {
            studentId: r.studentId,
            scheduledEventId,
            attendanceType,
          },
        },
        create: {
          studentId: r.studentId,
          subjectId: project.subjectId,
          projectId: project.id,
          attendanceType,
          scheduledEventId,
          presentationId: isReviewType ? scheduledEventId : null,
          meetingId: isReviewType ? null : scheduledEventId,
          status: nextStatus,
          sessionAt: eventRecord.scheduledAt,
          timeZone: eventRecord.timeZone || DEFAULT_TIMEZONE,
          remarks: nextRemarks,
          recordedById: req.user.id,
          recordedByRole: req.user.role,
        },
        update: {
          status: nextStatus,
          remarks: nextRemarks,
          sessionAt: eventRecord.scheduledAt,
          timeZone: eventRecord.timeZone || DEFAULT_TIMEZONE,
          recordedById: req.user.id,
          recordedByRole: req.user.role,
        },
      });
      out.push(rec);
    }
    return out;
  });

  await logActivity({
    userId: req.user.id,
    projectId: project.id,
    action: changes.length > 0 ? "PROJECT_ATTENDANCE_CORRECTED" : "PROJECT_ATTENDANCE_RECORDED",
    entityType: "ProjectAttendance",
    entityId: scheduledEventId,
    metadata: {
      projectId: project.id,
      projectTitle: project.title,
      attendanceType,
      scheduledEventId,
      eventTitle: eventRecord.title,
      sessionAt: eventRecord.scheduledAt,
      timeZone: eventRecord.timeZone || DEFAULT_TIMEZONE,
      correctionCount: changes.length,
      changes,
    },
  });

  // Optional duplicate-safe project attendance notification
  const cfg = await loadAttendanceSettings(prisma);
  if (cfg.ATTENDANCE_NOTIFY_PROJECT || cfg.ATTENDANCE_NOTIFY_ABSENT) {
    const typeLabel = ATTENDANCE_TYPE_LABELS[attendanceType] || attendanceType;
    const whenLabel = formatIstDateTime(eventRecord.scheduledAt, eventRecord.timeZone || DEFAULT_TIMEZONE);

    for (const rec of saved) {
      const student = memberMap.get(rec.studentId);
      if (!student || !student.isActive) continue;
      if (rec.status === "NOT_MARKED") continue;

      const shouldNotify =
        cfg.ATTENDANCE_NOTIFY_PROJECT ||
        (cfg.ATTENDANCE_NOTIFY_ABSENT && rec.status === "ABSENT");

      if (!shouldNotify) continue;

      await dispatchMultiChannel({
        dedupKey: `att-proj-${scheduledEventId}-${attendanceType}-${student.id}-${rec.status}`,
        channels: ["IN_APP", "EMAIL"],
        recipient: { ...student, studentId: student.id, isStudent: true },
        title: `${typeLabel} Attendance: ${rec.status}`,
        body: `Your attendance for "${eventRecord.title}" (${typeLabel}, ${project.title}) on ${whenLabel} was recorded as ${rec.status}.${rec.remarks ? ` Remarks: ${rec.remarks}` : ""}`,
        link: "/student/attendance",
        emailTemplate: "attendanceAlert",
        emailData: {
          subjectName: `${project.title} — ${typeLabel}: ${eventRecord.title}`,
          dateLabel: whenLabel,
          statusLabel: rec.status,
          alertReason: rec.remarks || "Sign in to SAPMS to view your full attendance summary.",
        },
        metadata: {
          notificationType: "ATTENDANCE_ALERT",
          projectId: project.id,
          eventId: scheduledEventId,
        },
      }).catch(() => {});
    }
  }

  res.status(201).json({
    message: changes.length > 0 ? "Project session attendance updated." : "Project session attendance saved.",
    count: saved.length,
    correctedCount: changes.length,
  });
});

/**
 * GET /api/attendance/history
 * Paginated unified attendance history (Daily + Project) strictly scoped by caller role.
 */
const getAttendanceHistory = asyncHandler(async (req, res) => {
  const {
    attendanceType = "ALL",
    academicYearId,
    semesterId,
    subjectId,
    projectId,
    status,
    startDate,
    endDate,
    search,
  } = req.query;
  const { page, limit } = parsePagination(req.query);

  const isMentor = req.user.role === "MENTOR";
  const isStudent = req.user.role === "STUDENT";
  const isFaculty = req.user.role === "FACULTY";

  let allowedSubjectIds = null;
  if (isFaculty) {
    const fac = await facultyOf(req.user);
    const subs = fac
      ? await prisma.facultySubject.findMany({ where: { facultyId: fac.id }, select: { subjectId: true } })
      : [];
    allowedSubjectIds = subs.map((s) => s.subjectId);
  }
  const projectScope = await scopeProjectWhere(req.user);

  const includeDaily = !isMentor && (attendanceType === "ALL" || attendanceType === "DAILY");
  const includeProject = attendanceType === "ALL" || attendanceType !== "DAILY";

  const dateFilter = {};
  if (startDate) {
    const w = parseIstDateWindow(startDate);
    if (w) dateFilter.gte = w.dayStart;
  }
  if (endDate) {
    const w = parseIstDateWindow(endDate);
    if (w) dateFilter.lt = w.dayEnd;
  }

  const searchFilter = search?.trim()
    ? {
        OR: [
          { name: { contains: search.trim(), mode: "insensitive" } },
          { enrollmentNumber: { contains: search.trim(), mode: "insensitive" } },
        ],
      }
    : undefined;

  const subjectRelFilter = {
    ...(academicYearId && { academicYearId }),
    ...(semesterId && { semesterId }),
  };

  let dailyRows = [];
  if (includeDaily && !projectId) {
    const dailyWhere = {
      ...(isStudent && { studentId: req.user.id }),
      ...(status && VALID_ATTENDANCE_STATUSES.includes(status) && { status }),
      ...(Object.keys(dateFilter).length && { date: dateFilter }),
      ...(Object.keys(subjectRelFilter).length && { subject: subjectRelFilter }),
      ...(searchFilter && { student: searchFilter }),
    };

    if (subjectId) {
      if (allowedSubjectIds && !allowedSubjectIds.includes(subjectId)) {
        dailyWhere.id = "__none__";
      } else {
        dailyWhere.subjectId = subjectId;
      }
    } else if (allowedSubjectIds) {
      dailyWhere.subjectId = { in: allowedSubjectIds.length ? allowedSubjectIds : ["__none__"] };
    }

    dailyRows = await prisma.attendanceRecord.findMany({
      where: dailyWhere,
      include: {
        student: { select: { id: true, name: true, enrollmentNumber: true, mobile: true } },
        subject: { select: { id: true, name: true, code: true, academicYearId: true, semesterId: true } },
        recordedBy: { select: { id: true, name: true } },
      },
      orderBy: { date: "desc" },
      take: 300,
    });
  }

  let projRows = [];
  if (includeProject) {
    const projWhere = {
      project: projectScope,
      ...(isStudent && { studentId: req.user.id }),
      ...(projectId && { projectId }),
      ...(subjectId && { subjectId }),
      ...(Object.keys(subjectRelFilter).length && { subject: subjectRelFilter }),
      ...(status && VALID_ATTENDANCE_STATUSES.includes(status) && { status }),
      ...(Object.keys(dateFilter).length && { sessionAt: dateFilter }),
      ...(searchFilter && { student: searchFilter }),
      ...(isMentor
        ? { attendanceType: "MENTOR_MEETING" }
        : attendanceType !== "ALL"
          ? { attendanceType }
          : {}),
    };

    projRows = await prisma.projectAttendance.findMany({
      where: projWhere,
      include: {
        student: { select: { id: true, name: true, enrollmentNumber: true, mobile: true } },
        subject: { select: { id: true, name: true, code: true } },
        project: { select: { id: true, title: true } },
        presentation: { select: { id: true, title: true } },
        meeting: { select: { id: true, title: true } },
        recordedBy: { select: { id: true, name: true } },
      },
      orderBy: { sessionAt: "desc" },
      take: 300,
    });
  }

  const combined = [
    ...dailyRows.map((r) => ({
      id: r.id,
      recordKind: "DAILY",
      attendanceType: "DAILY",
      attendanceTypeLabel: "Daily Attendance",
      status: normalizeAttendanceStatus(r.status, r.isPresent),
      dateTime: r.date,
      dateKey: formatIstDateKey(r.date),
      dateTimeLabel: formatIstDate(r.date),
      timeZone: DEFAULT_TIMEZONE,
      student: r.student,
      subject: r.subject,
      project: null,
      eventTitle: `${r.subject?.code || ""} Daily Roll-Call`,
      remarks: r.remarks || "",
      recordedBy: r.recordedBy?.name || "—",
      recordedByRole: r.recordedByRole || null,
      updatedAt: r.updatedAt || r.createdAt,
    })),
    ...projRows.map((r) => ({
      id: r.id,
      recordKind: "PROJECT",
      attendanceType: r.attendanceType,
      attendanceTypeLabel: ATTENDANCE_TYPE_LABELS[r.attendanceType] || r.attendanceType,
      status: normalizeAttendanceStatus(r.status, false),
      dateTime: r.sessionAt,
      dateKey: formatIstDateKey(r.sessionAt, r.timeZone || DEFAULT_TIMEZONE),
      dateTimeLabel: formatIstDateTime(r.sessionAt, r.timeZone || DEFAULT_TIMEZONE),
      timeZone: r.timeZone || DEFAULT_TIMEZONE,
      student: r.student,
      subject: r.subject,
      project: r.project,
      eventTitle: r.presentation?.title || r.meeting?.title || ATTENDANCE_TYPE_LABELS[r.attendanceType],
      remarks: r.remarks || "",
      recordedBy: r.recordedBy?.name || "—",
      recordedByRole: r.recordedByRole || null,
      updatedAt: r.updatedAt,
    })),
  ].sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));

  const total = combined.length;
  const start = (page - 1) * limit;
  const items = combined.slice(start, start + limit);

  res.json({
    records: items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  });
});

/**
 * GET /api/attendance/audit-logs
 * Returns attendance creation & correction audit history scoped by role.
 */
const getAttendanceAuditLogs = asyncHandler(async (req, res) => {
  const { subjectId, projectId } = req.query;
  const projectScope = await scopeProjectWhere(req.user);

  const where = {
    action: {
      in: [
        "ATTENDANCE_RECORDED",
        "ATTENDANCE_CORRECTED",
        "PROJECT_ATTENDANCE_RECORDED",
        "PROJECT_ATTENDANCE_CORRECTED",
      ],
    },
  };

  if (req.user.role === "MENTOR") {
    where.action = { in: ["PROJECT_ATTENDANCE_RECORDED", "PROJECT_ATTENDANCE_CORRECTED"] };
    where.project = projectScope;
  } else if (req.user.role === "FACULTY") {
    const fac = await facultyOf(req.user);
    const subs = fac
      ? await prisma.facultySubject.findMany({ where: { facultyId: fac.id }, select: { subjectId: true } })
      : [];
    const allowedSubIds = subs.map((s) => s.subjectId);
    where.OR = [
      { entityType: "AttendanceRecord", entityId: { in: allowedSubIds.length ? allowedSubIds : ["__none__"] } },
      { entityType: "ProjectAttendance", project: projectScope },
    ];
  }

  if (subjectId) where.entityId = subjectId;
  if (projectId) where.projectId = projectId;

  const logs = await prisma.activityLog.findMany({
    where,
    include: {
      user: { select: { id: true, name: true, role: true } },
      project: { select: { id: true, title: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  res.json(
    logs.map((l) => ({
      ...l,
      createdAtLabel: formatIstDateTime(l.createdAt),
    }))
  );
});

/**
 * GET /api/attendance/my
 * Read-only Student Attendance Dashboard (daily vs project kept strictly separate).
 */
const getMyAttendance = asyncHandler(async (req, res) => {
  if (req.user.role !== "STUDENT") {
    throw ApiError.forbidden("This endpoint is for student accounts only.");
  }

  const { subjectId, startDate, endDate, attendanceType } = req.query;
  const studentId = req.user.id;
  const cfg = await loadAttendanceSettings(prisma);
  const leavePolicy = cfg.ATTENDANCE_LEAVE_POLICY;

  const dateRange = {};
  if (startDate) {
    const w = parseIstDateWindow(startDate);
    if (w) dateRange.gte = w.dayStart;
  }
  if (endDate) {
    const w = parseIstDateWindow(endDate);
    if (w) dateRange.lt = w.dayEnd;
  }

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      name: true,
      enrollmentNumber: true,
      academicYearId: true,
      semesterId: true,
    },
  });
  if (!student) throw ApiError.notFound("Student profile not found.");

  const [allDaily, filteredDaily, filteredProject] = await Promise.all([
    prisma.attendanceRecord.findMany({
      where: { studentId },
      include: { subject: { select: { id: true, code: true, name: true } } },
    }),
    prisma.attendanceRecord.findMany({
      where: {
        studentId,
        ...(subjectId && { subjectId }),
        ...(Object.keys(dateRange).length && { date: dateRange }),
      },
      include: { subject: { select: { id: true, code: true, name: true } } },
      orderBy: { date: "desc" },
    }),
    prisma.projectAttendance.findMany({
      where: {
        studentId,
        ...(subjectId && { subjectId }),
        ...(attendanceType && attendanceType !== "ALL" && attendanceType !== "DAILY" && { attendanceType }),
        ...(Object.keys(dateRange).length && { sessionAt: dateRange }),
      },
      include: {
        subject: { select: { id: true, code: true, name: true } },
        project: { select: { id: true, title: true } },
        presentation: { select: { id: true, title: true } },
        meeting: { select: { id: true, title: true } },
      },
      orderBy: { sessionAt: "desc" },
    }),
  ]);

  const enrolledSubjects = await prisma.subject.findMany({
    where: {
      academicYearId: student.academicYearId,
      semesterId: student.semesterId,
      isActive: true,
    },
    select: { id: true, code: true, name: true },
    orderBy: { code: "asc" },
  });

  const subjectMap = new Map(
    enrolledSubjects.map((s) => [s.id, { subject: s, records: [] }])
  );
  for (const r of allDaily) {
    if (!subjectMap.has(r.subjectId)) {
      subjectMap.set(r.subjectId, { subject: r.subject, records: [] });
    }
    subjectMap.get(r.subjectId).records.push(r);
  }

  const subjectBreakdown = Array.from(subjectMap.values()).map(({ subject, records }) => {
    const stats = computeAttendanceStats(records, leavePolicy);
    const eligible =
      !cfg.ATTENDANCE_ENABLED ||
      cfg.MIN_ATTENDANCE_FOR_IDEA <= 0 ||
      !stats.hasRecords ||
      stats.percentage >= cfg.MIN_ATTENDANCE_FOR_IDEA;
    return {
      subject,
      ...stats,
      eligible,
    };
  });

  const dailySummary = computeAttendanceStats(filteredDaily, leavePolicy);
  const projectSummary = computeAttendanceStats(filteredProject, leavePolicy);

  const reviewRecords = filteredProject.filter((r) =>
    ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(r.attendanceType)
  );
  const meetingRecords = filteredProject.filter((r) =>
    ["MENTOR_MEETING", "FACULTY_MEETING"].includes(r.attendanceType)
  );

  const reviewSummary = computeAttendanceStats(reviewRecords, leavePolicy);
  const meetingSummary = computeAttendanceStats(meetingRecords, leavePolicy);

  const overallDailyStats = computeAttendanceStats(allDaily, leavePolicy);
  const isOverallEligible =
    !cfg.ATTENDANCE_ENABLED ||
    cfg.MIN_ATTENDANCE_FOR_IDEA <= 0 ||
    !overallDailyStats.hasRecords ||
    subjectBreakdown.every((sb) => sb.eligible);

  const showDailyHistory = !attendanceType || attendanceType === "ALL" || attendanceType === "DAILY";
  const showProjectHistory = !attendanceType || attendanceType !== "DAILY";

  const history = [
    ...(showDailyHistory
      ? filteredDaily.map((r) => ({
          id: r.id,
          recordKind: "DAILY",
          attendanceType: "DAILY",
          attendanceTypeLabel: "Daily Attendance",
          dateTime: r.date,
          dateTimeLabel: formatIstDate(r.date),
          subject: r.subject,
          project: null,
          eventTitle: `${r.subject?.code || ""} Lecture / Lab`,
          status: normalizeAttendanceStatus(r.status, r.isPresent),
          remarks: r.remarks || "",
        }))
      : []),
    ...(showProjectHistory
      ? filteredProject.map((r) => ({
          id: r.id,
          recordKind: "PROJECT",
          attendanceType: r.attendanceType,
          attendanceTypeLabel: ATTENDANCE_TYPE_LABELS[r.attendanceType] || r.attendanceType,
          dateTime: r.sessionAt,
          dateTimeLabel: formatIstDateTime(r.sessionAt, r.timeZone || DEFAULT_TIMEZONE),
          subject: r.subject,
          project: r.project,
          eventTitle: r.presentation?.title || r.meeting?.title || ATTENDANCE_TYPE_LABELS[r.attendanceType],
          status: normalizeAttendanceStatus(r.status, false),
          remarks: r.remarks || "",
        }))
      : []),
  ].sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));

  res.json({
    student,
    timeZone: DEFAULT_TIMEZONE,
    settings: cfg,
    dailySummary,
    projectSummary,
    reviewSummary,
    meetingSummary,
    subjectBreakdown,
    eligibility: {
      attendanceEnabled: cfg.ATTENDANCE_ENABLED,
      minRequired: cfg.MIN_ATTENDANCE_FOR_IDEA,
      leavePolicy,
      isEligibleForIdea: isOverallEligible,
      hasDailyRecords: overallDailyStats.hasRecords,
      overallDailyPercentage: overallDailyStats.percentage,
    },
    history,
  });
});

/**
 * GET /api/attendance/reports?reportType=daily|monthly|subject|student|project|review|meeting
 */
const getAttendanceReport = asyncHandler(async (req, res) => {
  const { reportType = "daily", ...filters } = req.query;

  if (req.user.role === "STUDENT" && reportType !== "student" && reportType !== "daily") {
    throw ApiError.forbidden("Students may only view their personal attendance report.");
  }

  const report = await generateAttendanceReport(reportType, req.user, filters);
  res.json(report);
});

/**
 * GET /api/attendance/reports/export?reportType=...&format=pdf|xlsx|csv
 */
const exportAttendanceReport = asyncHandler(async (req, res) => {
  const { reportType = "daily", format = "pdf", ...filters } = req.query;
  const fmt = String(format).toLowerCase();

  if (!["pdf", "xlsx", "csv"].includes(fmt)) {
    throw ApiError.badRequest("Format must be pdf, xlsx, or csv.");
  }
  if (req.user.role === "STUDENT" && reportType !== "student") {
    throw ApiError.forbidden("Students may only download their own attendance report.");
  }

  const report = await generateAttendanceReport(reportType, req.user, filters);

  const buffer =
    fmt === "xlsx"
      ? toXlsx(report)
      : fmt === "csv"
        ? toCsv(report)
        : await toPdf(report);

  const filename = `sapms-attendance-${reportType}-${formatIstDateKey(new Date())}.${fmt}`;
  res.setHeader("Content-Type", CONTENT_TYPES[fmt]);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});

/**
 * Generate manual WhatsApp share link for absent/low attendance alert (zero-cost wa.me).
 */
const getManualAttendanceWhatsAppLink = asyncHandler(async (req, res) => {
  const { studentId, message } = req.query;
  if (!studentId) throw ApiError.badRequest("studentId is required.");

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: { id: true, name: true, mobile: true },
  });
  if (!student) throw ApiError.notFound("Student not found.");

  const url = getManualWhatsAppShareUrl({
    phone: student.mobile,
    message: message || `Hello ${student.name}, please review your recent SAPMS attendance status in your student portal.`,
  });

  res.json({ url, phone: student.mobile });
});

module.exports = {
  getAttendance,
  getDailySheet,
  recordAttendance,
  getAttendanceSummary,
  getSubjectStudents,
  getProjectEvents,
  getProjectAttendanceSheet,
  recordProjectAttendance,
  getAttendanceHistory,
  getAttendanceAuditLogs,
  getMyAttendance,
  getAttendanceReport,
  exportAttendanceReport,
  getManualAttendanceWhatsAppLink,
};
