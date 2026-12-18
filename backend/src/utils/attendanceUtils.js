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
    ymd = dateInput.trim();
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
 * Normalize either new `status` enum strings or legacy boolean `isPresent` inputs.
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
      map.DAILY_ATTENDANCE_ENABLED !== undefined
        ? map.DAILY_ATTENDANCE_ENABLED === "true"
        : moduleEnabled;
    const projectEnabled =
      map.PROJECT_ATTENDANCE_ENABLED !== undefined
        ? map.PROJECT_ATTENDANCE_ENABLED === "true"
        : moduleEnabled;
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
      ATTENDANCE_NOTIFY_ABSENT: map.ATTENDANCE_NOTIFY_ABSENT === "true",
      ATTENDANCE_NOTIFY_LOW: map.ATTENDANCE_NOTIFY_LOW === "true",
      ATTENDANCE_NOTIFY_PROJECT: map.ATTENDANCE_NOTIFY_PROJECT === "true",
    };
  } catch {
    return defaults;
  }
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
  statusToLegacyBoolean,
  computeAttendanceStats,
  loadAttendanceSettings,
};
