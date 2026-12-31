/**
 * Pure cascading filter helpers shared across Attendance tabs (Daily, History, Reports)
 * and unit-tested directly so UI state and backend validation remain consistent.
 */

export function buildYearLabelMap(years = []) {
  const map = new Map();
  for (const y of years) {
    if (y?.id) map.set(y.id, y.label || y.name || "");
  }
  return map;
}

/**
 * Filter semesters by selected academicYearId, deduplicate by (academicYearId, number)
 * and id, and sort cleanly by academic year then ascending semester number.
 */
export function getFilteredSemesters(semesters = [], years = [], academicYearId = "") {
  const yearLabelMap = buildYearLabelMap(years);
  const scoped = academicYearId
    ? semesters.filter((s) => s.academicYearId === academicYearId)
    : semesters;

  const seenIds = new Set();
  const seenYearNumber = new Set();
  const unique = [];

  for (const sem of scoped) {
    if (!sem?.id || seenIds.has(sem.id)) continue;
    const compositeKey = `${sem.academicYearId || "none"}:${sem.number}`;
    if (seenYearNumber.has(compositeKey)) continue;
    seenIds.add(sem.id);
    seenYearNumber.add(compositeKey);
    unique.push(sem);
  }

  return unique.sort((a, b) => {
    const labelA = a.academicYear?.label || yearLabelMap.get(a.academicYearId) || "";
    const labelB = b.academicYear?.label || yearLabelMap.get(b.academicYearId) || "";
    if (labelA !== labelB) return labelB.localeCompare(labelA);
    return Number(a.number || 0) - Number(b.number || 0);
  });
}

/**
 * Show clean "Semester N" when one academic year is chosen, or
 * "Semester N (YYYY-YYYY)" when viewing All Academic Years so duplicates never confuse users.
 */
export function formatSemesterLabel(semester, years = [], selectedAcademicYearId = "") {
  if (!semester) return "";
  const base = `Semester ${semester.number}`;
  if (selectedAcademicYearId) return base;
  const yearLabel =
    semester.academicYear?.label || buildYearLabelMap(years).get(semester.academicYearId);
  return yearLabel ? `${base} (${yearLabel})` : base;
}

export function getFilteredSubjects(subjects = [], academicYearId = "", semesterId = "") {
  return subjects.filter((sub) => {
    if (academicYearId && sub.academicYearId !== academicYearId) return false;
    if (semesterId && sub.semesterId !== semesterId) return false;
    return true;
  });
}

export function getFilteredProjects(
  projects = [],
  academicYearId = "",
  semesterId = "",
  subjectId = ""
) {
  return projects.filter((p) => {
    const projSemesterId = p.semesterId || p.subject?.semesterId || "";
    if (academicYearId && p.academicYearId !== academicYearId) return false;
    if (semesterId && projSemesterId !== semesterId) return false;
    if (subjectId && p.subjectId !== subjectId) return false;
    return true;
  });
}

/**
 * Update one filter key and cascade resets down to any dependent filters whose
 * current value is no longer valid under the updated parent selection.
 */
export function applyCascadingFilters(
  prev,
  field,
  value,
  { years = [], semesters = [], subjects = [], projects = [] } = {}
) {
  const next = { ...prev, [field]: value };

  if (field === "academicYearId") {
    const validSemesters = getFilteredSemesters(semesters, years, next.academicYearId);
    if (next.semesterId && !validSemesters.some((s) => s.id === next.semesterId)) {
      next.semesterId = "";
    }
  }

  if (field === "academicYearId" || field === "semesterId") {
    const validSubjects = getFilteredSubjects(subjects, next.academicYearId, next.semesterId);
    if (next.subjectId && !validSubjects.some((s) => s.id === next.subjectId)) {
      next.subjectId = "";
    }
  }

  if (field === "academicYearId" || field === "semesterId" || field === "subjectId") {
    const validProjects = getFilteredProjects(
      projects,
      next.academicYearId,
      next.semesterId,
      next.subjectId
    );
    if (next.projectId && !validProjects.some((p) => p.id === next.projectId)) {
      next.projectId = "";
    }
  }

  return next;
}

/**
 * Reset filters that do not apply to the target reportType when switching reports.
 */
export function getCleanFiltersForReportType(prev = {}, nextReportType = "daily") {
  const next = { ...prev };
  if (nextReportType === "monthly") {
    next.startDate = "";
    next.endDate = "";
    next.attendanceType = "";
  } else {
    next.month = "";
  }
  if (nextReportType !== "student") {
    next.studentId = "";
  }
  if (["daily", "monthly", "subject"].includes(nextReportType)) {
    next.attendanceType = "";
  }
  if (nextReportType === "review" && next.attendanceType && !["REVIEW_1", "REVIEW_2", "FINAL_REVIEW"].includes(next.attendanceType)) {
    next.attendanceType = "";
  }
  if (nextReportType === "meeting" && next.attendanceType && !["MENTOR_MEETING", "FACULTY_MEETING"].includes(next.attendanceType)) {
    next.attendanceType = "";
  }
  return next;
}

/**
 * Produce canonical request parameters shared identically by report previews and exports.
 */
export function buildReportRequestParams(reportType, filters = {}) {
  const params = { reportType };
  const keys = [
    "academicYearId",
    "semesterId",
    "subjectId",
    "projectId",
    "studentId",
    "attendanceType",
    "month",
    "startDate",
    "endDate",
  ];
  for (const k of keys) {
    if (filters[k] !== undefined && filters[k] !== null && String(filters[k]).trim() !== "" && filters[k] !== "ALL") {
      params[k] = String(filters[k]).trim();
    }
  }
  return params;
}
