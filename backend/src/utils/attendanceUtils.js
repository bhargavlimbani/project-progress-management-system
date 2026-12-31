const DEFAULT_TIMEZONE = "Asia/Kolkata";

const VALID_ATTENDANCE_STATUSES = ["PRESENT", "ABSENT", "LEAVE", "NOT_MARKED"];
const VALID_ATTENDANCE_TYPES = [
  "DAILY",
  "REVIEW_1",
  "REVIEW_2",
  "FINAL_REVIEW",
  "MENTOR_MEETING",
  "FACULTY_MEETING",
];
const PROJECT_ATTENDANCE_TYPES = [
  "REVIEW_1",
  "REVIEW_2",
  "FINAL_REVIEW",
  "MENTOR_MEETING",
  "FACULTY_MEETING",
];
const VALID_LEAVE_POLICIES = ["EXCLUDE", "COUNT_AS_PRESENT", "COUNT_AS_ABSENT"];

const ATTENDANCE_TYPE_LABELS = {
  DAILY: "Daily Attendance",
  REVIEW_1: "Review 1",
  REVIEW_2: "Review 2",
  FINAL_REVIEW: "Final Review",
  MENTOR_MEETING: "Mentor Meeting",
  FACULTY_MEETING: "Faculty Meeting",
};

/**
 * Format any Date into YYYY-MM-DD in Asia/Kolkata (or supplied timeZone).
 */
function formatIstDateKey(dateInput, timeZone = DEFAULT_TIMEZONE) {
  if (!dateInput) return "";
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dt);
}

/**
 * Format Date + time cleanly for display in Asia/Kolkata.
 */
function formatIstDateTime(dateInput, timeZone = DEFAULT_TIMEZONE) {
  if (!dateInput) return "—";
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return "—";
  return dt.toLocaleString("en-IN", {
    timeZone,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function formatIstDate(dateInput, timeZone = DEFAULT_TIMEZONE) {
  if (!dateInput) return "—";
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return "—";
  return dt.toLocaleDateString("en-IN", {
    timeZone,
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

/**
 * Parse a YYYY-MM-DD string (or Date) into an exact Asia/Kolkata midnight window
 * [dayStart, dayEnd) so date queries never drift across UTC midnight boundaries.
 */
function parseIstDateWindow(dateInput, timeZone = DEFAULT_TIMEZONE) {
  let ymd = "";
  if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    const raw = dateInput.trim();
    const [y, m, d] = raw.split("-").map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() + 1 !== m ||
      check.getUTCDate() !== d
    ) {
      return null;
    }
    ymd = raw;
  } else {
    ymd = formatIstDateKey(dateInput, timeZone);
  }
  if (!ymd) return null;

  const dayStart = new Date(`${ymd}T00:00:00+05:30`);
  if (Number.isNaN(dayStart.getTime())) return null;
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  return { ymd, dayStart, dayEnd };
}

/**
 * Parse month "YYYY-MM" into an IST date window [monthStart, nextMonthStart).
 */
function parseIstMonthWindow(monthStr) {
  if (!monthStr || !/^\d{4}-\d{2}$/.test(String(monthStr).trim())) return null;
  const [yStr, mStr] = String(monthStr).trim().split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  if (!year || month < 1 || month > 12) return null;

  const startYmd = `${yStr}-${mStr}-01`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endYmd = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;

  const start = new Date(`${startYmd}T00:00:00+05:30`);
  const end = new Date(`${endYmd}T00:00:00+05:30`);
  return { month: `${yStr}-${mStr}`, start, end };
}

/**
 * Normalize either new `status` enum strings or legacy boolean `isPresent` inputs (lenient read helper).
 */
function normalizeAttendanceStatus(status, isPresent) {
  if (typeof status === "string") {
    const upper = status.trim().toUpperCase();
    if (VALID_ATTENDANCE_STATUSES.includes(upper)) return upper;
  }
  if (typeof isPresent === "boolean") {
    return isPresent ? "PRESENT" : "ABSENT";
  }
  return "NOT_MARKED";
}

/**
 * Strict status parser for write payloads: returns valid enum string or null if invalid/missing.
 */
function parseStrictAttendanceStatus(status, isPresent) {
  if (status !== undefined && status !== null && String(status).trim() !== "") {
    if (typeof status !== "string") return null;
    const upper = status.trim().toUpperCase();
    return VALID_ATTENDANCE_STATUSES.includes(upper) ? upper : null;
  }
  if (typeof isPresent === "boolean") {
    return isPresent ? "PRESENT" : "ABSENT";
  }
  return null;
}

/**
 * Validate submitted attendance payload rows (non-empty, valid statuses, no duplicate studentId).
 */
function validateSubmittedAttendanceRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { valid: false, message: "records array is required and cannot be empty." };
  }
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    const sid = r && typeof r.studentId === "string" ? r.studentId.trim() : "";
    if (!sid) {
      return { valid: false, message: `records[${i}].studentId is required.` };
    }
    if (seen.has(sid)) {
      return { valid: false, message: `Duplicate studentId "${sid}" in attendance submission.` };
    }
    seen.add(sid);

    const parsedStatus = parseStrictAttendanceStatus(r.status, r.isPresent);
    if (!parsedStatus) {
      return {
        valid: false,
        message: `Invalid attendance status "${r.status}" for student "${sid}". Allowed values: ${VALID_ATTENDANCE_STATUSES.join(", ")}.`,
      };
    }

    const remarks =
      r.remarks !== undefined && r.remarks !== null && String(r.remarks).trim() !== ""
        ? String(r.remarks).trim().slice(0, 500)
        : null;

    normalized.push({
      studentId: sid,
      status: parsedStatus,
      remarks,
      expectedUpdatedAt: r.expectedUpdatedAt ? String(r.expectedUpdatedAt) : null,
    });
  }
  return { valid: true, items: normalized };
}

/**
 * Deterministically classify a Meeting record as MENTOR_MEETING or FACULTY_MEETING
 * purely from backend meeting/project ownership fields (never from caller role).
 */
function classifyMeetingAttendanceType(meeting) {
  if (!meeting) return "FACULTY_MEETING";
  const hasMentor = Boolean(meeting.mentorId);
  const hasFaculty = Boolean(meeting.facultyId);
  if (hasMentor && !hasFaculty) return "MENTOR_MEETING";
  if (hasFaculty && !hasMentor) return "FACULTY_MEETING";

  const conductorRole = meeting.conductedBy?.role || meeting.conductedByRole;
  if (conductorRole === "MENTOR") return "MENTOR_MEETING";
  if (conductorRole === "FACULTY" || conductorRole === "ADMIN") return "FACULTY_MEETING";

  const conductorId = meeting.conductedById;
  if (conductorId && meeting.project?.mentor?.userId && conductorId === meeting.project.mentor.userId) {
    return "MENTOR_MEETING";
  }
  if (conductorId && meeting.project?.faculty?.userId && conductorId === meeting.project.faculty.userId) {
    return "FACULTY_MEETING";
  }

  return hasMentor ? "MENTOR_MEETING" : "FACULTY_MEETING";
}

/**
 * Infer default AttendanceType for a Presentation record.
 */
function inferReviewTypeFromPresentation(pres) {
  const title = String(pres?.title || "").toLowerCase();
  if (pres?.type === "FINAL" || /\bfinal\b/i.test(title)) return "FINAL_REVIEW";
  if (/\breview\s*2\b|\br2\b|\bphase\s*2\b/i.test(title)) return "REVIEW_2";
  if (/\breview\s*1\b|\br1\b|\bphase\s*1\b/i.test(title)) return "REVIEW_1";
  return "REVIEW_1";
}

/**
 * Compute allowed review attendanceType(s) for a Presentation, respecting explicit title/type hints
 * and any existing recorded attendance type (preventing multi-type duplicates per scheduled event).
 */
function getAllowedReviewTypesForPresentation(pres, lockedType = null) {
  if (lockedType && ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(lockedType)) {
    return [lockedType];
  }
  const title = String(pres?.title || "");
  const hasR1 = /\breview\s*1\b|\br1\b|\bphase\s*1\b/i.test(title);
  const hasR2 = /\breview\s*2\b|\br2\b|\bphase\s*2\b/i.test(title);
  const hasFinal = pres?.type === "FINAL" || /\bfinal\b/i.test(title);

  if (hasFinal && !hasR1 && !hasR2) return ["FINAL_REVIEW"];
  if (hasR1 && !hasR2 && !hasFinal) return ["REVIEW_1"];
  if (hasR2 && !hasR1 && !hasFinal) return ["REVIEW_2"];
  return ["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"];
}

function statusToLegacyBoolean(status) {
  return status === "PRESENT";
}

/**
 * Compute attendance statistics respecting NOT_MARKED exclusion and LEAVE policy.
 */
function computeAttendanceStats(records = [], leavePolicy = "EXCLUDE") {
  let presentCount = 0;
  let absentCount = 0;
  let leaveCount = 0;
  let notMarkedCount = 0;

  for (const r of records) {
    const s = normalizeAttendanceStatus(r.status, r.isPresent);
    if (s === "PRESENT") presentCount += 1;
    else if (s === "ABSENT") absentCount += 1;
    else if (s === "LEAVE") leaveCount += 1;
    else notMarkedCount += 1;
  }

  const policy = VALID_LEAVE_POLICIES.includes(leavePolicy) ? leavePolicy : "EXCLUDE";
  const markedSessions =
    presentCount + absentCount + (policy === "EXCLUDE" ? 0 : leaveCount);
  const attendedCount =
    presentCount + (policy === "COUNT_AS_PRESENT" ? leaveCount : 0);

  const hasRecords = markedSessions > 0;
  const percentage = hasRecords
    ? Math.round((attendedCount / markedSessions) * 1000) / 10
    : null;

  return {
    totalRecords: records.length,
    markedSessions,
    totalSessions: markedSessions,
    presentCount,
    absentCount,
    leaveCount,
    notMarkedCount,
    attendedCount,
    percentage,
    hasRecords,
  };
}

/**
 * Load attendance-related system settings with safe optional defaults.
 */
async function loadAttendanceSettings(prismaClient) {
  const defaults = {
    ATTENDANCE_ENABLED: false,
    DAILY_ATTENDANCE_ENABLED: false,
    PROJECT_ATTENDANCE_ENABLED: false,
    MIN_ATTENDANCE_FOR_IDEA: 0,
    ATTENDANCE_LEAVE_POLICY: "EXCLUDE",
    ATTENDANCE_NOTIFY_ABSENT: false,
    ATTENDANCE_NOTIFY_LOW: false,
    ATTENDANCE_NOTIFY_PROJECT: false,
  };

  try {
    const rows = await prismaClient.systemSetting.findMany({
      where: { key: { in: Object.keys(defaults) } },
    });
    const map = {};
    for (const r of rows) map[r.key] = r.value;

    const moduleEnabled = map.ATTENDANCE_ENABLED === "true";
    const dailyEnabled =
      moduleEnabled &&
      (map.DAILY_ATTENDANCE_ENABLED !== undefined
        ? map.DAILY_ATTENDANCE_ENABLED === "true"
        : true);
    const projectEnabled =
      moduleEnabled &&
      (map.PROJECT_ATTENDANCE_ENABLED !== undefined
        ? map.PROJECT_ATTENDANCE_ENABLED === "true"
        : true);
    const minIdea = Math.max(0, Math.min(100, Number(map.MIN_ATTENDANCE_FOR_IDEA || 0) || 0));
    const leavePolicy = VALID_LEAVE_POLICIES.includes(map.ATTENDANCE_LEAVE_POLICY)
      ? map.ATTENDANCE_LEAVE_POLICY
      : "EXCLUDE";

    return {
      ATTENDANCE_ENABLED: moduleEnabled,
      DAILY_ATTENDANCE_ENABLED: dailyEnabled,
      PROJECT_ATTENDANCE_ENABLED: projectEnabled,
      MIN_ATTENDANCE_FOR_IDEA: minIdea,
      ATTENDANCE_LEAVE_POLICY: leavePolicy,
      ATTENDANCE_NOTIFY_ABSENT: moduleEnabled && map.ATTENDANCE_NOTIFY_ABSENT === "true",
      ATTENDANCE_NOTIFY_LOW: moduleEnabled && map.ATTENDANCE_NOTIFY_LOW === "true",
      ATTENDANCE_NOTIFY_PROJECT: moduleEnabled && map.ATTENDANCE_NOTIFY_PROJECT === "true",
    };
  } catch {
    return defaults;
  }
}

/**
 * Normalize filter query params across history, report preview, and PDF/XLSX/CSV exports
 * so blank strings never diverge between preview and download requests.
 */
function normalizeAttendanceFilters(query = {}) {
  const clean = (v) => {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    return s === "" ? undefined : s;
  };
  return {
    academicYearId: clean(query.academicYearId),
    semesterId: clean(query.semesterId),
    subjectId: clean(query.subjectId),
    projectId: clean(query.projectId),
    studentId: clean(query.studentId),
    attendanceType: clean(query.attendanceType),
    status: clean(query.status),
    month: clean(query.month),
    startDate: clean(query.startDate),
    endDate: clean(query.endDate),
    search: clean(query.search),
  };
}

module.exports = {
  DEFAULT_TIMEZONE,
  VALID_ATTENDANCE_STATUSES,
  VALID_ATTENDANCE_TYPES,
  PROJECT_ATTENDANCE_TYPES,
  VALID_LEAVE_POLICIES,
  ATTENDANCE_TYPE_LABELS,
  formatIstDateKey,
  formatIstDateTime,
  formatIstDate,
  parseIstDateWindow,
  parseIstMonthWindow,
  normalizeAttendanceStatus,
  parseStrictAttendanceStatus,
  validateSubmittedAttendanceRecords,
  classifyMeetingAttendanceType,
  inferReviewTypeFromPresentation,
  getAllowedReviewTypesForPresentation,
  statusToLegacyBoolean,
  computeAttendanceStats,
  loadAttendanceSettings,
  normalizeAttendanceFilters,
};
