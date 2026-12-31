import { useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  UserCheck,
  Calendar,
  BookOpen,
  CheckCircle2,
  XCircle,
  Clock,
  MinusCircle,
  Save,
  BarChart2,
  ShieldAlert,
  Search,
  History,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  MessageCircle,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import {
  academicApi,
  subjectApi,
  projectApi,
  attendanceApi,
  settingApi,
} from "../../services/index.js";
import { apiErrorMessage } from "../../utils/format.js";
import { ATTENDANCE_STATUS_META, ATTENDANCE_TYPE_LABELS } from "../../utils/constants.js";
import {
  getFilteredSemesters,
  formatSemesterLabel,
  getFilteredSubjects,
  getFilteredProjects,
  applyCascadingFilters,
  getCleanFiltersForReportType,
  buildReportRequestParams,
} from "../../utils/attendanceFilters.js";
import {
  PageHeader,
  Tabs,
  StatusBadge,
  ConfirmationDialog,
  EmptyState,
} from "../../components/ui/index.js";

function istTodayYmd() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const STATUS_BUTTONS = [
  { key: "PRESENT", label: "Present", icon: CheckCircle2, color: "#22c55e", bg: "rgba(34,197,94,0.16)" },
  { key: "ABSENT", label: "Absent", icon: XCircle, color: "#ef4444", bg: "rgba(239,68,68,0.16)" },
  { key: "LEAVE", label: "Leave", icon: Clock, color: "#f59e0b", bg: "rgba(245,158,11,0.16)" },
  { key: "NOT_MARKED", label: "Not Marked", icon: MinusCircle, color: "#94a3b8", bg: "rgba(148,163,184,0.16)" },
];

const PROJECT_TYPE_OPTIONS = [
  { value: "REVIEW_1", label: "Review 1" },
  { value: "REVIEW_2", label: "Review 2" },
  { value: "FINAL_REVIEW", label: "Final Review" },
  { value: "MENTOR_MEETING", label: "Mentor Meeting" },
  { value: "FACULTY_MEETING", label: "Faculty Meeting" },
];

const REPORT_TYPES = [
  { value: "daily", label: "Daily Attendance Report" },
  { value: "monthly", label: "Monthly Attendance Report" },
  { value: "subject", label: "Subject-Wise Report" },
  { value: "student", label: "Individual Student Report" },
  { value: "project", label: "Project-Wise Report" },
  { value: "review", label: "Review-Wise Report" },
  { value: "meeting", label: "Meeting Attendance Report" },
];

export default function Attendance() {
  const { user } = useAuth();
  const isAdmin = user?.role === "ADMIN";
  const isFaculty = user?.role === "FACULTY";
  const isMentor = user?.role === "MENTOR";
  const canDaily = isAdmin || isFaculty;

  const [activeTab, setActiveTab] = useState(canDaily ? "daily" : "project");
  const [settings, setSettings] = useState({});
  const [years, setYears] = useState([]);
  const [semesters, setSemesters] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [projects, setProjects] = useState([]);
  const [initLoading, setInitLoading] = useState(true);

  useEffect(() => {
    async function init() {
      setInitLoading(true);
      try {
        const [yrRes, semRes, subRes, projRes, setRes] = await Promise.all([
          academicApi.getYears().catch(() => ({ data: [] })),
          academicApi.getSemesters().catch(() => ({ data: [] })),
          subjectApi.list({ limit: 200 }).catch(() => ({ data: [] })),
          projectApi.list({ limit: 200 }).catch(() => ({ data: { projects: [] } })),
          settingApi.get().catch(() => ({ data: {} })),
        ]);

        const yrList = yrRes.data || [];
        const semList = semRes.data || [];
        const allSubs = subRes.data?.subjects || subRes.data || [];
        const visibleSubs = isFaculty
          ? allSubs.filter((s) => s.faculty?.some((f) => f.faculty?.userId === user?.id))
          : allSubs;
        const projList = projRes.data?.projects || projRes.data || [];

        setYears(yrList);
        setSemesters(semList);
        setSubjects(visibleSubs);
        setProjects(projList);
        setSettings(setRes.data || {});
      } catch (err) {
        toast.error(apiErrorMessage(err));
      } finally {
        setInitLoading(false);
      }
    }
    init();
  }, [isFaculty, user?.id]);

  const attendanceEnabled = settings.ATTENDANCE_ENABLED === "true";
  const dailyTrackingEnabled =
    attendanceEnabled &&
    (settings.DAILY_ATTENDANCE_ENABLED !== undefined
      ? settings.DAILY_ATTENDANCE_ENABLED === "true"
      : true);
  const projectTrackingEnabled =
    attendanceEnabled &&
    (settings.PROJECT_ATTENDANCE_ENABLED !== undefined
      ? settings.PROJECT_ATTENDANCE_ENABLED === "true"
      : true);
  const minPercentage = Number(settings.MIN_ATTENDANCE_FOR_IDEA || "0");

  const tabs = [
    ...(canDaily ? [{ key: "daily", label: "Daily Attendance", icon: UserCheck }] : []),
    { key: "project", label: "Project Attendance", icon: FolderKanban },
    { key: "history", label: "Attendance History", icon: History },
    { key: "reports", label: "Reports & Analytics", icon: BarChart2 },
  ];

  return (
    <div style={{ maxWidth: 1280, margin: "0 auto", paddingBottom: 60 }}>
      <PageHeader
        icon={UserCheck}
        title="Attendance Management"
        subtitle="Manage daily subject roll-calls, review/meeting sessions, audit history, and exportable reports (IST)."
      />

      {/* Institutional Policy Banner */}
      <div
        className="glass-card"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          padding: "12px 16px",
          marginBottom: 18,
          borderColor: attendanceEnabled ? "rgba(59,130,246,0.3)" : "rgba(148,163,184,0.2)",
          background: attendanceEnabled ? "rgba(59,130,246,0.08)" : "rgba(15,23,42,0.5)",
        }}
      >
        <div className="flex items-center gap-3">
          <ShieldAlert size={19} color={attendanceEnabled ? "var(--blue-400)" : "var(--slate-400)"} />
          <div style={{ fontSize: "0.85rem" }}>
            <strong style={{ color: "var(--white)" }}>
              Tracking: {attendanceEnabled ? `Active (Daily ${dailyTrackingEnabled ? "ON" : "OFF"} · Project ${projectTrackingEnabled ? "ON" : "OFF"})` : "Disabled (Default Optional)"}
            </strong>
            <span style={{ color: "var(--slate-400)", marginLeft: 10 }}>
              {attendanceEnabled && minPercentage > 0
                ? `Idea rule: ${minPercentage}% min daily attendance (${settings.ATTENDANCE_LEAVE_POLICY || "EXCLUDE"}).`
                : "Idea rule: Optional — project idea submissions are unblocked."}
            </span>
          </div>
        </div>
        <span className="badge badge-gray">Time Zone: Asia/Kolkata</span>
      </div>

      <Tabs active={activeTab} onChange={setActiveTab} tabs={tabs} />

      {initLoading ? (
        <div className="glass-card" style={{ padding: 48, textAlign: "center" }}>
          <Loader2 size={24} className="spin" />
        </div>
      ) : activeTab === "daily" && canDaily ? (
        <DailyAttendanceTab
          years={years}
          semesters={semesters}
          subjects={subjects}
          dailyTrackingEnabled={dailyTrackingEnabled}
        />
      ) : activeTab === "project" ? (
        <ProjectAttendanceTab
          years={years}
          semesters={semesters}
          subjects={subjects}
          projects={projects}
          user={user}
          projectTrackingEnabled={projectTrackingEnabled}
        />
      ) : activeTab === "history" ? (
        <AttendanceHistoryTab
          years={years}
          semesters={semesters}
          subjects={subjects}
          projects={projects}
          isMentor={isMentor}
        />
      ) : (
        <AttendanceReportsTab
          years={years}
          semesters={semesters}
          subjects={subjects}
          projects={projects}
          isMentor={isMentor}
          user={user}
        />
      )}
    </div>
  );
}

/* ── TAB 1: DAILY ATTENDANCE ──────────────────────────────────────────────── */

function DailyAttendanceTab({ years, semesters, subjects, dailyTrackingEnabled }) {
  const [selectedYearId, setSelectedYearId] = useState("");
  const [selectedSemesterId, setSelectedSemesterId] = useState("");
  const [selectedSubjectId, setSelectedSubjectId] = useState("");
  const [selectedDate, setSelectedDate] = useState(istTodayYmd);
  const [searchQuery, setSearchQuery] = useState("");

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [sheetError, setSheetError] = useState("");
  const [attendanceMap, setAttendanceMap] = useState({});
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const sheetReqRef = useRef(0);

  const filteredSemesters = useMemo(
    () => getFilteredSemesters(semesters, years, selectedYearId),
    [semesters, years, selectedYearId]
  );

  const filteredSubjects = useMemo(
    () => getFilteredSubjects(subjects, selectedYearId, selectedSemesterId),
    [subjects, selectedYearId, selectedSemesterId]
  );

  useEffect(() => {
    if (selectedSemesterId && !filteredSemesters.some((s) => s.id === selectedSemesterId)) {
      setSelectedSemesterId("");
    }
  }, [filteredSemesters, selectedSemesterId]);

  useEffect(() => {
    if (filteredSubjects.length > 0 && !filteredSubjects.some((s) => s.id === selectedSubjectId)) {
      setSelectedSubjectId(filteredSubjects[0].id);
    } else if (filteredSubjects.length === 0) {
      setSelectedSubjectId("");
      setSheet(null);
      setAttendanceMap({});
      setSheetError("");
    }
  }, [filteredSubjects, selectedSubjectId]);

  const loadSheet = async () => {
    const reqId = ++sheetReqRef.current;
    setSheet(null);
    setAttendanceMap({});
    setSheetError("");
    if (!selectedSubjectId || !selectedDate) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const { data } = await attendanceApi.getDailySheet({
        subjectId: selectedSubjectId,
        date: selectedDate,
      });
      if (reqId !== sheetReqRef.current) return;
      setSheet(data);
      const map = {};
      for (const row of data.students || []) {
        map[row.studentId] = {
          status: row.status || "NOT_MARKED",
          remarks: row.remarks || "",
          wasSavedStatus: row.saved ? row.status : "NOT_MARKED",
          wasSavedRemarks: row.saved ? row.remarks || "" : "",
          expectedUpdatedAt: row.updatedAt || null,
        };
      }
      setAttendanceMap(map);
    } catch (err) {
      if (reqId !== sheetReqRef.current) return;
      const msg = apiErrorMessage(err);
      setSheetError(msg);
      toast.error(msg);
    } finally {
      if (reqId === sheetReqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    loadSheet();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSubjectId, selectedDate]);

  const setStudentStatus = (studentId, status) => {
    setAttendanceMap((prev) => ({
      ...prev,
      [studentId]: { ...prev[studentId], status },
    }));
  };

  const setStudentRemarks = (studentId, remarks) => {
    setAttendanceMap((prev) => ({
      ...prev,
      [studentId]: { ...prev[studentId], remarks },
    }));
  };

  const markAll = (status) => {
    setAttendanceMap((prev) => {
      const next = { ...prev };
      for (const id of Object.keys(next)) {
        next[id] = { ...next[id], status };
      }
      return next;
    });
  };

  const overwriteCount = useMemo(() => {
    return Object.values(attendanceMap).filter(
      (v) =>
        v.wasSavedStatus &&
        v.wasSavedStatus !== "NOT_MARKED" &&
        (v.wasSavedStatus !== v.status || (v.wasSavedRemarks || "") !== (v.remarks || ""))
    ).length;
  }, [attendanceMap]);

  const submitAttendance = async (overwriteConfirmed = false) => {
    if (!selectedSubjectId || !selectedDate) return toast.error("Please select a subject and valid date.");
    if (loading || sheetError) return toast.error("Wait for the attendance sheet to finish loading.");
    const rows = Object.entries(attendanceMap).map(([studentId, val]) => ({
      studentId,
      status: val.status,
      remarks: val.remarks || null,
      ...(val.expectedUpdatedAt && { expectedUpdatedAt: val.expectedUpdatedAt }),
    }));
    if (!rows.length) return toast.error("No students to save.");

    if (overwriteCount > 0 && !overwriteConfirmed) {
      setConfirmOverwriteOpen(true);
      return;
    }

    setSaving(true);
    try {
      const { data } = await attendanceApi.recordDaily({
        subjectId: selectedSubjectId,
        date: selectedDate,
        records: rows,
        overwriteConfirmed,
      });
      toast.success(data?.message || `Saved attendance for ${rows.length} students.`);
      setConfirmOverwriteOpen(false);
      await loadSheet();
    } catch (err) {
      if (err?.response?.status === 409 && err?.response?.data?.requiresOverwriteConfirmation) {
        setConfirmOverwriteOpen(true);
      } else {
        toast.error(apiErrorMessage(err));
        if (err?.response?.data?.concurrentConflict) {
          await loadSheet();
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const shareWhatsApp = async (studentId) => {
    try {
      const { data } = await attendanceApi.getWhatsAppLink({
        studentId,
        subjectId: selectedSubjectId,
        date: selectedDate,
      });
      if (data?.url) window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    }
  };

  const students = sheet?.students || [];
  const filteredRows = students.filter(
    (row) =>
      !searchQuery.trim() ||
      row.student.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      row.student.enrollmentNumber.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const counts = useMemo(() => {
    const c = { PRESENT: 0, ABSENT: 0, LEAVE: 0, NOT_MARKED: 0 };
    for (const v of Object.values(attendanceMap)) {
      c[v.status || "NOT_MARKED"] = (c[v.status || "NOT_MARKED"] || 0) + 1;
    }
    return c;
  }, [attendanceMap]);

  return (
    <div>
      {/* Filters */}
      <div className="glass-card" style={{ padding: 16, marginBottom: 18 }}>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
          <div className="form-group">
            <label className="form-label">Academic Year</label>
            <select
              className="form-input"
              value={selectedYearId}
              onChange={(e) => {
                setSelectedYearId(e.target.value);
                setSelectedSemesterId("");
              }}
            >
              <option value="">All Academic Years</option>
              {years.map((y) => (
                <option key={y.id} value={y.id}>
                  {y.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Semester</label>
            <select
              className="form-input"
              value={selectedSemesterId}
              disabled={filteredSemesters.length === 0}
              onChange={(e) => setSelectedSemesterId(e.target.value)}
            >
              {filteredSemesters.length === 0 ? (
                <option value="">No semesters for selected year</option>
              ) : (
                <>
                  <option value="">All Semesters</option>
                  {filteredSemesters.map((sem) => (
                    <option key={sem.id} value={sem.id}>
                      {formatSemesterLabel(sem, years, selectedYearId)}
                    </option>
                  ))}
                </>
              )}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Subject</label>
            <select
              className="form-input"
              value={selectedSubjectId}
              disabled={filteredSubjects.length === 0}
              onChange={(e) => setSelectedSubjectId(e.target.value)}
            >
              {filteredSubjects.length === 0 ? (
                <option value="">No matching subjects</option>
              ) : (
                filteredSubjects.map((sub) => (
                  <option key={sub.id} value={sub.id}>
                    {sub.code} - {sub.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Date (IST)</label>
            <div className="flex items-center gap-2">
              <Calendar size={16} color="var(--slate-400)" />
              <input
                type="date"
                className="form-input"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
              />
            </div>
          </div>
        </div>
      </div>

      {!dailyTrackingEnabled && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(148,163,184,0.3)",
            background: "rgba(148,163,184,0.08)",
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: "0.8125rem",
            color: "var(--slate-300)",
          }}
        >
          <AlertTriangle size={16} color="var(--slate-400)" />
          <span>
            Daily subject attendance tracking is currently disabled in System Settings. Historical records remain preserved and viewable, but new roll-calls cannot be saved.
          </span>
        </div>
      )}

      {sheetError && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(239,68,68,0.35)",
            background: "rgba(239,68,68,0.08)",
            color: "#fca5a5",
            fontSize: "0.82rem",
          }}
        >
          {sheetError}
        </div>
      )}

      {/* Warning banner if saved records exist */}
      {sheet?.hasSavedRecords && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(245,158,11,0.3)",
            background: "rgba(245,158,11,0.08)",
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: "0.8125rem",
          }}
        >
          <AlertTriangle size={16} color="#f59e0b" />
          <span>
            Previously saved records exist for <strong>{selectedDate}</strong> ({sheet.savedCount} marked). Changing saved statuses will prompt overwrite confirmation and write an audit log.
          </span>
        </div>
      )}

      {/* KPI Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginBottom: 16 }}>
        <StatBox label="Total Students" value={students.length} color="var(--white)" />
        <StatBox label="Present" value={counts.PRESENT} color="#22c55e" />
        <StatBox label="Absent" value={counts.ABSENT} color="#ef4444" />
        <StatBox label="Approved Leave" value={counts.LEAVE} color="#f59e0b" />
        <StatBox label="Not Marked" value={counts.NOT_MARKED} color="var(--slate-400)" />
      </div>

      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 mb-4" style={{ flexWrap: "wrap" }}>
        <div className="flex gap-2" style={{ flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading || saving || !dailyTrackingEnabled || students.length === 0 || Boolean(sheetError)}
            onClick={() => markAll("PRESENT")}
          >
            <CheckCircle2 size={14} color="#22c55e" /> Mark All Present
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading || saving || !dailyTrackingEnabled || students.length === 0 || Boolean(sheetError)}
            onClick={() => markAll("ABSENT")}
          >
            <XCircle size={14} color="#ef4444" /> Mark All Absent
          </button>
        </div>

        <div className="flex items-center gap-3" style={{ flexWrap: "wrap" }}>
          <div style={{ position: "relative" }}>
            <Search size={15} color="var(--slate-400)" style={{ position: "absolute", left: 10, top: 10 }} />
            <input
              type="text"
              placeholder="Search name or enrollment..."
              className="form-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{ paddingLeft: 32, width: 230, fontSize: "0.85rem" }}
            />
          </div>

          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || loading || !dailyTrackingEnabled || !selectedSubjectId || !selectedDate || students.length === 0 || Boolean(sheetError)}
            onClick={() => submitAttendance(false)}
          >
            <Save size={15} />
            {saving ? "Saving..." : sheet?.hasSavedRecords ? "Update Attendance" : "Save Attendance"}
          </button>
        </div>
      </div>

      {/* Roll Call Table */}
      <div className="glass-card" style={{ padding: 0, overflow: "hidden" }}>
        {loading ? (
          <div style={{ padding: 48, textAlign: "center" }}>
            <Loader2 size={22} className="spin" />
          </div>
        ) : !selectedSubjectId ? (
          <div style={{ padding: 36 }}>
            <EmptyState
              compact
              icon={BookOpen}
              title="No matching subjects"
              message="No subject matches the selected academic year and semester."
            />
          </div>
        ) : filteredRows.length === 0 ? (
          <div style={{ padding: 36 }}>
            <EmptyState
              compact
              icon={BookOpen}
              title="No students found"
              message="Select a subject with active students or clear your search filter."
            />
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table" style={{ width: "100%", margin: 0 }}>
              <thead>
                <tr>
                  <th style={{ width: 140 }}>Enrollment No</th>
                  <th>Student Name</th>
                  <th style={{ width: 390 }}>Status (Default: Not Marked)</th>
                  <th>Remarks</th>
                  <th style={{ width: 70, textAlign: "right" }}>Share</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row) => {
                  const val = attendanceMap[row.studentId] || { status: "NOT_MARKED", remarks: "" };
                  return (
                    <tr key={row.studentId}>
                      <td style={{ fontWeight: 600, color: "var(--purple-400)" }}>
                        {row.student.enrollmentNumber}
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: "var(--white)" }}>{row.student.name}</div>
                        <div style={{ fontSize: "0.72rem", color: "var(--slate-400)" }}>{row.student.email}</div>
                      </td>
                      <td>
                        <div className="flex gap-1" style={{ flexWrap: "wrap" }}>
                          {STATUS_BUTTONS.map((btn) => {
                            const Icon = btn.icon;
                            const active = val.status === btn.key;
                            return (
                              <button
                                key={btn.key}
                                type="button"
                                onClick={() => setStudentStatus(row.studentId, btn.key)}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  padding: "5px 9px",
                                  borderRadius: 16,
                                  fontSize: "0.74rem",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                  border: active ? `1px solid ${btn.color}` : "1px solid rgba(255,255,255,0.08)",
                                  background: active ? btn.bg : "transparent",
                                  color: active ? btn.color : "var(--slate-400)",
                                }}
                              >
                                <Icon size={13} />
                                {btn.label}
                              </button>
                            );
                          })}
                        </div>
                      </td>
                      <td>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="Reason / note..."
                          value={val.remarks}
                          onChange={(e) => setStudentRemarks(row.studentId, e.target.value)}
                          style={{ height: 32, fontSize: "0.8rem" }}
                        />
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {row.student.hasPhone && row.saved && val.wasSavedStatus !== "NOT_MARKED" && (
                          <button
                            type="button"
                            className="btn-icon-sm"
                            disabled={val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")}
                            title={
                              val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")
                                ? "Save updated attendance first before sharing via WhatsApp"
                                : "Share saved status via WhatsApp (wa.me)"
                            }
                            onClick={() => shareWhatsApp(row.studentId)}
                            style={{
                              color:
                                val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")
                                  ? "var(--slate-500)"
                                  : "#22c55e",
                            }}
                          >
                            <MessageCircle size={15} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmationDialog
        open={confirmOverwriteOpen}
        onClose={() => setConfirmOverwriteOpen(false)}
        onConfirm={() => submitAttendance(true)}
        title="Confirm Attendance Update"
        message={`This action will overwrite ${overwriteCount} previously saved attendance record(s) for ${selectedDate} and log the correction in the audit trail.`}
        confirmLabel="Confirm & Update"
        tone="warning"
      />
    </div>
  );
}

/* ── TAB 2: PROJECT REVIEW & MEETING ATTENDANCE ───────────────────────────── */

function ProjectAttendanceTab({ years, semesters, subjects, projects, user, projectTrackingEnabled }) {
  const isMentor = user?.role === "MENTOR";
  const isFaculty = user?.role === "FACULTY";

  const [cascading, setCascading] = useState({
    academicYearId: "",
    semesterId: "",
    subjectId: "",
    projectId: "",
  });
  const [selectedType, setSelectedType] = useState(isMentor ? "MENTOR_MEETING" : "ALL");
  const [selectedDate, setSelectedDate] = useState("");
  const [events, setEvents] = useState([]);
  const [selectedEventKey, setSelectedEventKey] = useState(""); // `${scheduledEventId}::${attendanceType}`
  const [overrideType, setOverrideType] = useState("");

  const [loadingEvents, setLoadingEvents] = useState(false);
  const [loadingSheet, setLoadingSheet] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [eventsError, setEventsError] = useState("");
  const [sheetError, setSheetError] = useState("");
  const [attendanceMap, setAttendanceMap] = useState({});
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const eventsReqRef = useRef(0);
  const sheetReqRef = useRef(0);

  const filteredSemesters = useMemo(
    () => getFilteredSemesters(semesters, years, cascading.academicYearId),
    [semesters, years, cascading.academicYearId]
  );

  const filteredSubjects = useMemo(
    () => getFilteredSubjects(subjects, cascading.academicYearId, cascading.semesterId),
    [subjects, cascading.academicYearId, cascading.semesterId]
  );

  const filteredProjects = useMemo(
    () =>
      getFilteredProjects(
        projects,
        cascading.academicYearId,
        cascading.semesterId,
        cascading.subjectId
      ),
    [projects, cascading.academicYearId, cascading.semesterId, cascading.subjectId]
  );

  const updateProjectFilter = (field, value) => {
    setCascading((prev) =>
      applyCascadingFilters(prev, field, value, { years, semesters, subjects, projects })
    );
  };

  const loadEvents = async () => {
    const reqId = ++eventsReqRef.current;
    setLoadingEvents(true);
    setEventsError("");
    setSheet(null);
    setAttendanceMap({});
    setSheetError("");
    try {
      const params = {
        ...(!isMentor && cascading.academicYearId && { academicYearId: cascading.academicYearId }),
        ...(!isMentor && cascading.semesterId && { semesterId: cascading.semesterId }),
        ...(!isMentor && cascading.subjectId && { subjectId: cascading.subjectId }),
        ...(cascading.projectId && { projectId: cascading.projectId }),
        ...(selectedType && selectedType !== "ALL" && { attendanceType: selectedType }),
        ...(selectedDate && { date: selectedDate }),
      };
      const { data } = await attendanceApi.getProjectEvents(params);
      if (reqId !== eventsReqRef.current) return;
      const list = data || [];
      setEvents(list);
      if (list.length) {
        const first = list[0];
        const nextKey = `${first.scheduledEventId}::${first.attendanceType}`;
        setSelectedEventKey((prev) =>
          list.some((e) => `${e.scheduledEventId}::${e.attendanceType}` === prev) ? prev : nextKey
        );
      } else {
        setSelectedEventKey("");
      }
    } catch (err) {
      if (reqId !== eventsReqRef.current) return;
      const msg = apiErrorMessage(err);
      setEventsError(msg);
      setEvents([]);
      setSelectedEventKey("");
      toast.error(msg);
    } finally {
      if (reqId === eventsReqRef.current) setLoadingEvents(false);
    }
  };

  useEffect(() => {
    loadEvents();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cascading, selectedType, selectedDate]);

  const activeEvent = useMemo(
    () => events.find((e) => `${e.scheduledEventId}::${e.attendanceType}` === selectedEventKey) || null,
    [events, selectedEventKey]
  );

  useEffect(() => {
    if (activeEvent) setOverrideType(activeEvent.attendanceType);
    else setOverrideType("");
  }, [activeEvent]);

  const effectiveType = overrideType || activeEvent?.attendanceType || "";

  const loadProjectSheet = async () => {
    const reqId = ++sheetReqRef.current;
    setSheet(null);
    setAttendanceMap({});
    setSheetError("");
    if (!activeEvent || !effectiveType) {
      setLoadingSheet(false);
      return;
    }
    setLoadingSheet(true);
    try {
      const { data } = await attendanceApi.getProjectSheet({
        scheduledEventId: activeEvent.scheduledEventId,
        attendanceType: effectiveType,
      });
      if (reqId !== sheetReqRef.current) return;
      setSheet(data);
      const map = {};
      for (const row of data.students || []) {
        map[row.studentId] = {
          status: row.status || "NOT_MARKED",
          remarks: row.remarks || "",
          wasSavedStatus: row.saved ? row.status : "NOT_MARKED",
          wasSavedRemarks: row.saved ? row.remarks || "" : "",
          expectedUpdatedAt: row.updatedAt || null,
        };
      }
      setAttendanceMap(map);
    } catch (err) {
      if (reqId !== sheetReqRef.current) return;
      const msg = apiErrorMessage(err);
      setSheetError(msg);
      toast.error(msg);
    } finally {
      if (reqId === sheetReqRef.current) setLoadingSheet(false);
    }
  };

  useEffect(() => {
    if (activeEvent && effectiveType) loadProjectSheet();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEventKey, effectiveType]);

  const overwriteCount = useMemo(() => {
    return Object.values(attendanceMap).filter(
      (v) =>
        v.wasSavedStatus &&
        v.wasSavedStatus !== "NOT_MARKED" &&
        (v.wasSavedStatus !== v.status || (v.wasSavedRemarks || "") !== (v.remarks || ""))
    ).length;
  }, [attendanceMap]);

  const saveProjectAttendance = async (overwriteConfirmed = false) => {
    if (!activeEvent || !effectiveType) return;
    if (loadingEvents || loadingSheet || sheetError) return toast.error("Wait for session sheet to finish loading.");
    const records = Object.entries(attendanceMap).map(([studentId, val]) => ({
      studentId,
      status: val.status,
      remarks: val.remarks || null,
      ...(val.expectedUpdatedAt && { expectedUpdatedAt: val.expectedUpdatedAt }),
    }));
    if (!records.length) return toast.error("No project team members found.");

    if (overwriteCount > 0 && !overwriteConfirmed) {
      setConfirmOverwriteOpen(true);
      return;
    }

    setSaving(true);
    try {
      const { data } = await attendanceApi.recordProject({
        scheduledEventId: activeEvent.scheduledEventId,
        attendanceType: effectiveType,
        records,
        overwriteConfirmed,
      });
      toast.success(data?.message || "Project session attendance recorded.");
      setConfirmOverwriteOpen(false);
      await Promise.all([loadProjectSheet(), loadEvents()]);
    } catch (err) {
      if (err?.response?.status === 409 && err?.response?.data?.requiresOverwriteConfirmation) {
        setConfirmOverwriteOpen(true);
      } else {
        toast.error(apiErrorMessage(err));
        if (err?.response?.data?.concurrentConflict) {
          await loadProjectSheet();
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const markAllProject = (status) => {
    setAttendanceMap((prev) => {
      const next = { ...prev };
      for (const id of Object.keys(next)) {
        next[id] = { ...next[id], status };
      }
      return next;
    });
  };

  const shareProjectWhatsApp = async (studentId) => {
    try {
      const { data } = await attendanceApi.getWhatsAppLink({
        studentId,
        scheduledEventId: activeEvent.scheduledEventId,
        attendanceType: effectiveType,
      });
      if (data?.url) window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    }
  };

  const allowedFilterTypes = isMentor
    ? [{ value: "MENTOR_MEETING", label: "Mentor Meetings" }]
    : isFaculty
      ? [
          { value: "ALL", label: "All Authorized Reviews & Meetings" },
          { value: "REVIEW_1", label: "Review 1" },
          { value: "REVIEW_2", label: "Review 2" },
          { value: "FINAL_REVIEW", label: "Final Review" },
          { value: "FACULTY_MEETING", label: "Faculty Meeting" },
        ]
      : [{ value: "ALL", label: "All Reviews & Meetings" }, ...PROJECT_TYPE_OPTIONS];

  return (
    <div>
      {!projectTrackingEnabled && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(148,163,184,0.3)",
            background: "rgba(148,163,184,0.08)",
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: "0.8125rem",
            color: "var(--slate-300)",
          }}
        >
          <AlertTriangle size={16} color="var(--slate-400)" />
          <span>
            Project review &amp; meeting attendance tracking is currently disabled in System Settings. Historical records remain preserved, but new entries cannot be saved.
          </span>
        </div>
      )}

      {/* Filters for existing scheduled Presentations & Meetings */}
      <div className="glass-card" style={{ padding: 16, marginBottom: 18 }}>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(185px, 1fr))", gap: 12 }}>
          {!isMentor && (
            <>
              <div className="form-group">
                <label className="form-label">Academic Year</label>
                <select
                  className="form-input"
                  value={cascading.academicYearId}
                  onChange={(e) => updateProjectFilter("academicYearId", e.target.value)}
                >
                  <option value="">All Academic Years</option>
                  {years.map((y) => (
                    <option key={y.id} value={y.id}>{y.label}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Semester</label>
                <select
                  className="form-input"
                  value={cascading.semesterId}
                  disabled={filteredSemesters.length === 0}
                  onChange={(e) => updateProjectFilter("semesterId", e.target.value)}
                >
                  {filteredSemesters.length === 0 ? (
                    <option value="">No semesters</option>
                  ) : (
                    <>
                      <option value="">All Semesters</option>
                      {filteredSemesters.map((s) => (
                        <option key={s.id} value={s.id}>
                          {formatSemesterLabel(s, years, cascading.academicYearId)}
                        </option>
                      ))}
                    </>
                  )}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Subject</label>
                <select
                  className="form-input"
                  value={cascading.subjectId}
                  disabled={filteredSubjects.length === 0}
                  onChange={(e) => updateProjectFilter("subjectId", e.target.value)}
                >
                  {filteredSubjects.length === 0 ? (
                    <option value="">No matching subjects</option>
                  ) : (
                    <>
                      <option value="">All Subjects</option>
                      {filteredSubjects.map((s) => (
                        <option key={s.id} value={s.id}>{s.code} - {s.name}</option>
                      ))}
                    </>
                  )}
                </select>
              </div>
            </>
          )}

          <div className="form-group">
            <label className="form-label">Project</label>
            <select
              className="form-input"
              value={cascading.projectId}
              disabled={filteredProjects.length === 0}
              onChange={(e) => updateProjectFilter("projectId", e.target.value)}
            >
              {filteredProjects.length === 0 ? (
                <option value="">No matching projects</option>
              ) : (
                <>
                  <option value="">All Accessible Projects</option>
                  {filteredProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </>
              )}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Session Type</label>
            <select
              className="form-input"
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value)}
            >
              {allowedFilterTypes.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Filter by Date (Optional)</label>
            <input
              type="date"
              className="form-input"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
            />
          </div>

          <div className="form-group" style={{ gridColumn: "span 2" }}>
            <label className="form-label">Scheduled Review / Meeting Session</label>
            <select
              className="form-input"
              value={selectedEventKey}
              onChange={(e) => setSelectedEventKey(e.target.value)}
            >
              {events.length === 0 ? (
                <option value="">No scheduled sessions found</option>
              ) : (
                events.map((ev) => (
                  <option
                    key={`${ev.scheduledEventId}::${ev.attendanceType}`}
                    value={`${ev.scheduledEventId}::${ev.attendanceType}`}
                  >
                    [{ATTENDANCE_TYPE_LABELS[ev.attendanceType] || ev.attendanceType}] {ev.projectTitle} — {ev.title} ({ev.sessionLabel})
                  </option>
                ))
              )}
            </select>
          </div>
        </div>
      </div>

      {eventsError && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(239,68,68,0.35)",
            background: "rgba(239,68,68,0.08)",
            color: "#fca5a5",
            fontSize: "0.82rem",
          }}
        >
          {eventsError}
        </div>
      )}

      {loadingEvents ? (
        <div className="glass-card" style={{ padding: 48, textAlign: "center" }}>
          <Loader2 size={22} className="spin" />
        </div>
      ) : !activeEvent ? (
        <div className="glass-card" style={{ padding: 36 }}>
          <EmptyState
            compact
            icon={FolderKanban}
            title="No scheduled sessions available"
            message="Schedule a Presentation / Review or Mentor / Faculty Meeting first; sessions appear here automatically without duplicating schedules."
          />
        </div>
      ) : (
        <>
          <div className="glass-card" style={{ padding: 16, marginBottom: 16 }}>
            <div className="flex items-center justify-between gap-3" style={{ flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: "0.75rem", color: "var(--purple-400)", fontWeight: 700 }}>
                  {sheet?.project?.title || activeEvent.projectTitle} · {activeEvent.subjectLabel}
                </div>
                <h3 style={{ fontSize: "1.05rem", fontWeight: 700, marginTop: 2 }}>{activeEvent.title}</h3>
                <div style={{ fontSize: "0.8rem", color: "var(--slate-400)", marginTop: 4 }}>
                  Session Time: {activeEvent.sessionLabel} ({activeEvent.timeZone}) · Venue: {activeEvent.venue} · Completed sessions still require explicit attendance marking.
                </div>
              </div>

              <div className="flex items-center gap-2" style={{ flexWrap: "wrap" }}>
                {!activeEvent.lockedType && activeEvent.allowedTypes?.length > 1 ? (
                  <select
                    className="form-input"
                    value={effectiveType}
                    onChange={(e) => setOverrideType(e.target.value)}
                    style={{ width: 170 }}
                  >
                    {activeEvent.allowedTypes.map((t) => (
                      <option key={t} value={t}>
                        {ATTENDANCE_TYPE_LABELS[t] || t}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="badge badge-purple">
                    {ATTENDANCE_TYPE_LABELS[effectiveType] || effectiveType}
                  </span>
                )}

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingSheet || loadingEvents || saving || !projectTrackingEnabled || !(sheet?.students?.length) || Boolean(sheetError)}
                  onClick={() => markAllProject("PRESENT")}
                >
                  <CheckCircle2 size={14} color="#22c55e" /> Mark All Present
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingSheet || loadingEvents || saving || !projectTrackingEnabled || !(sheet?.students?.length) || Boolean(sheetError)}
                  onClick={() => markAllProject("ABSENT")}
                >
                  <XCircle size={14} color="#ef4444" /> Mark All Absent
                </button>

                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving || loadingSheet || loadingEvents || !projectTrackingEnabled || !(sheet?.students?.length) || Boolean(sheetError)}
                  onClick={() => saveProjectAttendance(false)}
                >
                  <Save size={15} />
                  {saving ? "Saving..." : sheet?.hasSavedRecords ? "Update Session Attendance" : "Save Session Attendance"}
                </button>
              </div>
            </div>
          </div>

          {sheetError && (
            <div
              className="glass-card"
              style={{
                padding: "10px 14px",
                marginBottom: 16,
                borderColor: "rgba(239,68,68,0.35)",
                background: "rgba(239,68,68,0.08)",
                color: "#fca5a5",
                fontSize: "0.82rem",
              }}
            >
              {sheetError}
            </div>
          )}

          <div className="glass-card" style={{ padding: 0, overflow: "hidden" }}>
            {loadingSheet ? (
              <div style={{ padding: 48, textAlign: "center" }}>
                <Loader2 size={22} className="spin" />
              </div>
            ) : !(sheet?.students?.length) ? (
              <div style={{ padding: 36 }}>
                <EmptyState
                  compact
                  icon={FolderKanban}
                  title="No students in project team"
                  message="Only team members enrolled in the selected project appear here."
                />
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table" style={{ width: "100%", margin: 0 }}>
                  <thead>
                    <tr>
                      <th style={{ width: 140 }}>Enrollment No</th>
                      <th>Team Member</th>
                      <th style={{ width: 390 }}>Session Status</th>
                      <th>Remarks</th>
                      <th style={{ width: 70, textAlign: "right" }}>Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.students.map((m) => {
                      const val = attendanceMap[m.studentId] || { status: "NOT_MARKED", remarks: "" };
                      return (
                        <tr key={m.studentId}>
                          <td style={{ fontWeight: 600, color: "var(--purple-400)" }}>
                            {m.student.enrollmentNumber}
                          </td>
                          <td>
                            <div style={{ fontWeight: 600, color: "var(--white)" }}>
                              {m.student.name}{" "}
                              {m.isLead && <span className="badge badge-purple" style={{ marginLeft: 6 }}>Lead</span>}
                            </div>
                            <div style={{ fontSize: "0.72rem", color: "var(--slate-400)" }}>{m.student.email}</div>
                          </td>
                          <td>
                            <div className="flex gap-1" style={{ flexWrap: "wrap" }}>
                              {STATUS_BUTTONS.map((btn) => {
                                const Icon = btn.icon;
                                const active = val.status === btn.key;
                                return (
                                  <button
                                    key={btn.key}
                                    type="button"
                                    onClick={() =>
                                      setAttendanceMap((prev) => ({
                                        ...prev,
                                        [m.studentId]: { ...prev[m.studentId], status: btn.key },
                                      }))
                                    }
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: 4,
                                      padding: "5px 9px",
                                      borderRadius: 16,
                                      fontSize: "0.74rem",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      border: active ? `1px solid ${btn.color}` : "1px solid rgba(255,255,255,0.08)",
                                      background: active ? btn.bg : "transparent",
                                      color: active ? btn.color : "var(--slate-400)",
                                    }}
                                  >
                                    <Icon size={13} />
                                    {btn.label}
                                  </button>
                                );
                              })}
                            </div>
                          </td>
                          <td>
                            <input
                              type="text"
                              className="form-input"
                              placeholder="Viva / meeting note..."
                              value={val.remarks}
                              onChange={(e) =>
                                setAttendanceMap((prev) => ({
                                  ...prev,
                                  [m.studentId]: { ...prev[m.studentId], remarks: e.target.value },
                                }))
                              }
                              style={{ height: 32, fontSize: "0.8rem" }}
                            />
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {m.student.hasPhone && m.saved && val.wasSavedStatus !== "NOT_MARKED" && (
                              <button
                                type="button"
                                className="btn-icon-sm"
                                disabled={val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")}
                                title={
                                  val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")
                                    ? "Save updated session attendance first before sharing via WhatsApp"
                                    : "Share saved status via WhatsApp (wa.me)"
                                }
                                onClick={() => shareProjectWhatsApp(m.studentId)}
                                style={{
                                  color:
                                    val.wasSavedStatus !== val.status || (val.wasSavedRemarks || "") !== (val.remarks || "")
                                      ? "var(--slate-500)"
                                      : "#22c55e",
                                }}
                              >
                                <MessageCircle size={15} />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      <ConfirmationDialog
        open={confirmOverwriteOpen}
        onClose={() => setConfirmOverwriteOpen(false)}
        onConfirm={() => saveProjectAttendance(true)}
        title="Confirm Session Attendance Update"
        message={`This action will update ${overwriteCount} previously saved session attendance record(s) and add an audit entry.`}
        confirmLabel="Confirm & Update"
        tone="warning"
      />
    </div>
  );
}

/* ── TAB 3: ATTENDANCE HISTORY & CORRECTION AUDIT LOGS ────────────────────── */

function AttendanceHistoryTab({ years, semesters, subjects, projects, isMentor }) {
  const [subView, setSubView] = useState("records"); // "records" | "audit"
  const [filters, setFilters] = useState({
    academicYearId: "",
    semesterId: "",
    subjectId: "",
    projectId: "",
    attendanceType: isMentor ? "MENTOR_MEETING" : "ALL",
    status: "",
    startDate: "",
    endDate: "",
    search: "",
  });
  const [page, setPage] = useState(1);
  const [records, setRecords] = useState([]);
  const [total, setTotal] = useState(0);
  const [auditLogs, setAuditLogs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const historyReqRef = useRef(0);

  const filteredSemesters = useMemo(
    () => getFilteredSemesters(semesters, years, filters.academicYearId),
    [semesters, years, filters.academicYearId]
  );

  const filteredSubjects = useMemo(
    () => getFilteredSubjects(subjects, filters.academicYearId, filters.semesterId),
    [subjects, filters.academicYearId, filters.semesterId]
  );

  const filteredProjects = useMemo(
    () =>
      getFilteredProjects(
        projects,
        filters.academicYearId,
        filters.semesterId,
        filters.subjectId
      ),
    [projects, filters.academicYearId, filters.semesterId, filters.subjectId]
  );

  const updateFilter = (field, value) => {
    setPage(1);
    setFilters((prev) =>
      applyCascadingFilters(prev, field, value, { years, semesters, subjects, projects })
    );
  };

  const loadHistory = async () => {
    const reqId = ++historyReqRef.current;
    setLoading(true);
    setHistoryError("");
    try {
      if (subView === "records") {
        const cleanFilters = {};
        for (const [k, v] of Object.entries(filters)) {
          if (v !== "" && v !== null && v !== undefined) cleanFilters[k] = v;
        }
        const { data } = await attendanceApi.getHistory({ ...cleanFilters, page, limit: 25 });
        if (reqId !== historyReqRef.current) return;
        setRecords(data.records || []);
        setTotal(data.total || 0);
      } else {
        const { data } = await attendanceApi.getAuditLogs({
          ...(filters.subjectId && { subjectId: filters.subjectId }),
          ...(filters.projectId && { projectId: filters.projectId }),
          ...(filters.attendanceType && filters.attendanceType !== "ALL" && { attendanceType: filters.attendanceType }),
          ...(filters.startDate && { startDate: filters.startDate }),
          ...(filters.endDate && { endDate: filters.endDate }),
        });
        if (reqId !== historyReqRef.current) return;
        setAuditLogs(data || []);
      }
    } catch (err) {
      if (reqId !== historyReqRef.current) return;
      const msg = apiErrorMessage(err);
      setHistoryError(msg);
      toast.error(msg);
    } finally {
      if (reqId === historyReqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subView, page, filters]);

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4" style={{ flexWrap: "wrap" }}>
        <div className="flex gap-2">
          <button
            type="button"
            className={`btn btn-sm ${subView === "records" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => setSubView("records")}
          >
            <History size={14} /> Session Records
          </button>
          <button
            type="button"
            className={`btn btn-sm ${subView === "audit" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => setSubView("audit")}
          >
            <ShieldAlert size={14} /> Correction Audit Trail
          </button>
        </div>
      </div>

      <div className="glass-card" style={{ padding: 16, marginBottom: 16 }}>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
          {!isMentor && (
            <>
              <select
                className="form-input"
                value={filters.academicYearId}
                onChange={(e) => updateFilter("academicYearId", e.target.value)}
              >
                <option value="">All Academic Years</option>
                {years.map((y) => <option key={y.id} value={y.id}>{y.label}</option>)}
              </select>
              <select
                className="form-input"
                value={filters.semesterId}
                disabled={filteredSemesters.length === 0}
                onChange={(e) => updateFilter("semesterId", e.target.value)}
              >
                {filteredSemesters.length === 0 ? (
                  <option value="">No semesters</option>
                ) : (
                  <>
                    <option value="">All Semesters</option>
                    {filteredSemesters.map((s) => (
                      <option key={s.id} value={s.id}>
                        {formatSemesterLabel(s, years, filters.academicYearId)}
                      </option>
                    ))}
                  </>
                )}
              </select>
              <select
                className="form-input"
                value={filters.subjectId}
                disabled={filteredSubjects.length === 0}
                onChange={(e) => updateFilter("subjectId", e.target.value)}
              >
                {filteredSubjects.length === 0 ? (
                  <option value="">No matching subjects</option>
                ) : (
                  <>
                    <option value="">All Subjects</option>
                    {filteredSubjects.map((s) => <option key={s.id} value={s.id}>{s.code} - {s.name}</option>)}
                  </>
                )}
              </select>
            </>
          )}
          <select
            className="form-input"
            value={filters.projectId}
            disabled={filteredProjects.length === 0}
            onChange={(e) => updateFilter("projectId", e.target.value)}
          >
            {filteredProjects.length === 0 ? (
              <option value="">No matching projects</option>
            ) : (
              <>
                <option value="">All Projects</option>
                {filteredProjects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
              </>
            )}
          </select>
          {!isMentor && (
            <select
              className="form-input"
              value={filters.attendanceType}
              onChange={(e) => updateFilter("attendanceType", e.target.value)}
            >
              <option value="ALL">All Types (Daily &amp; Project)</option>
              <option value="DAILY">Daily Attendance</option>
              {PROJECT_TYPE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          )}
          <select
            className="form-input"
            value={filters.status}
            onChange={(e) => updateFilter("status", e.target.value)}
          >
            <option value="">All Statuses</option>
            {Object.entries(ATTENDANCE_STATUS_META).map(([k, v]) => (
              <option key={k} value={k}>{v.label}</option>
            ))}
          </select>
          <input
            type="date"
            className="form-input"
            value={filters.startDate}
            onChange={(e) => updateFilter("startDate", e.target.value)}
            title="Start Date (IST)"
          />
          <input
            type="date"
            className="form-input"
            value={filters.endDate}
            onChange={(e) => updateFilter("endDate", e.target.value)}
            title="End Date (IST)"
          />
          <input
            type="text"
            className="form-input"
            placeholder="Student name or roll..."
            value={filters.search}
            onChange={(e) => updateFilter("search", e.target.value)}
          />
        </div>
      </div>

      {historyError && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 14,
            borderColor: "rgba(239,68,68,0.35)",
            background: "rgba(239,68,68,0.08)",
            color: "#fca5a5",
            fontSize: "0.82rem",
          }}
        >
          {historyError}
        </div>
      )}

      <div className="glass-card" style={{ padding: 0, overflow: "hidden" }}>
        {loading ? (
          <div style={{ padding: 48, textAlign: "center" }}>
            <Loader2 size={22} className="spin" />
          </div>
        ) : subView === "records" ? (
          records.length === 0 ? (
            <div style={{ padding: 36 }}>
              <EmptyState compact icon={History} title="No attendance records match filters" message="Try widening the date range or status filter." />
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="table" style={{ width: "100%", margin: 0 }}>
                <thead>
                  <tr>
                    <th>Date / Time (IST)</th>
                    <th>Type</th>
                    <th>Student</th>
                    <th>Context</th>
                    <th>Status</th>
                    <th>Remarks</th>
                    <th>Recorded By</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((r) => {
                    const meta = ATTENDANCE_STATUS_META[r.status] || { label: r.status, tone: "gray" };
                    return (
                      <tr key={`${r.recordKind}-${r.id}`}>
                        <td style={{ fontSize: "0.8rem", whiteSpace: "nowrap" }}>{r.dateTimeLabel}</td>
                        <td><span className="badge badge-purple">{r.attendanceTypeLabel}</span></td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{r.student?.name}</div>
                          <div style={{ fontSize: "0.72rem", color: "var(--slate-400)" }}>{r.student?.enrollmentNumber}</div>
                        </td>
                        <td style={{ fontSize: "0.8rem" }}>
                          <div>{r.project ? r.project.title : `${r.subject?.code || ""} - ${r.subject?.name || ""}`}</div>
                          <div style={{ fontSize: "0.72rem", color: "var(--slate-400)" }}>{r.eventTitle}</div>
                        </td>
                        <td><StatusBadge tone={meta.tone} label={meta.label} size="sm" /></td>
                        <td style={{ fontSize: "0.8rem", color: "var(--slate-300)" }}>{r.remarks || "—"}</td>
                        <td style={{ fontSize: "0.8rem" }}>{r.recordedBy}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {total > 25 && (
                <div className="flex items-center justify-between" style={{ padding: "12px 16px", borderTop: "1px solid rgba(255,255,255,0.06)" }}>
                  <span style={{ fontSize: "0.8rem", color: "var(--slate-400)" }}>Showing page {page} ({total} total)</span>
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Prev</button>
                    <button type="button" className="btn btn-secondary btn-sm" disabled={page * 25 >= total} onClick={() => setPage((p) => p + 1)}>Next</button>
                  </div>
                </div>
              )}
            </div>
          )
        ) : auditLogs.length === 0 ? (
          <div style={{ padding: 36 }}>
            <EmptyState compact icon={ShieldAlert} title="No audit logs yet" message="Attendance recordings and corrections appear here with timestamp and diff details." />
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table" style={{ width: "100%", margin: 0 }}>
              <thead>
                <tr>
                  <th>Timestamp (IST)</th>
                  <th>Action</th>
                  <th>Actor</th>
                  <th>Target</th>
                  <th>Changes Summary</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td style={{ fontSize: "0.8rem", whiteSpace: "nowrap" }}>{log.createdAtLabel}</td>
                    <td>
                      <StatusBadge
                        tone={log.action.includes("CORRECTED") ? "orange" : "blue"}
                        label={log.action.replace(/_/g, " ")}
                        size="sm"
                      />
                    </td>
                    <td style={{ fontSize: "0.82rem" }}>{log.user?.name || "System"} ({log.user?.role})</td>
                    <td style={{ fontSize: "0.8rem" }}>{log.project?.title || log.metadata?.subjectCode || log.entityId}</td>
                    <td style={{ fontSize: "0.78rem", color: "var(--slate-300)" }}>
                      {Array.isArray(log.metadata?.changes) && log.metadata.changes.length > 0
                        ? log.metadata.changes.map((c, idx) => (
                            <div key={idx}>
                              {c.enrollmentNumber || c.studentName}: {c.fromStatus} → <strong>{c.toStatus}</strong>
                            </div>
                          ))
                        : `${log.metadata?.totalRecords ?? 0} entry(s) saved (${log.metadata?.date || ""})`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/* ── TAB 4: REPORTS & ANALYTICS ───────────────────────────────────────────── */

function AttendanceReportsTab({ years, semesters, subjects, projects, isMentor, user }) {
  const isFaculty = user?.role === "FACULTY";
  const [reportType, setReportType] = useState(isMentor ? "meeting" : "daily");
  const [filters, setFilters] = useState({
    academicYearId: "",
    semesterId: "",
    subjectId: "",
    projectId: "",
    studentId: "",
    attendanceType: "",
    month: "",
    startDate: "",
    endDate: "",
  });
  const [reportStudents, setReportStudents] = useState([]);
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [report, setReport] = useState(null);
  const [reportError, setReportError] = useState("");
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const reportReqRef = useRef(0);
  const studentsReqRef = useRef(0);

  const filteredSemesters = useMemo(
    () => getFilteredSemesters(semesters, years, filters.academicYearId),
    [semesters, years, filters.academicYearId]
  );

  const filteredSubjects = useMemo(
    () => getFilteredSubjects(subjects, filters.academicYearId, filters.semesterId),
    [subjects, filters.academicYearId, filters.semesterId]
  );

  const filteredProjects = useMemo(
    () =>
      getFilteredProjects(
        projects,
        filters.academicYearId,
        filters.semesterId,
        filters.subjectId
      ),
    [projects, filters.academicYearId, filters.semesterId, filters.subjectId]
  );

  const updateFilter = (field, value) => {
    setFilters((prev) =>
      applyCascadingFilters(prev, field, value, { years, semesters, subjects, projects })
    );
  };

  const handleReportTypeChange = (nextType) => {
    setReportType(nextType);
    setFilters((prev) => getCleanFiltersForReportType(prev, nextType));
  };

  const reportParams = useMemo(
    () => buildReportRequestParams(reportType, filters),
    [reportType, filters]
  );

  useEffect(() => {
    if (reportType !== "student") {
      setReportStudents([]);
      return;
    }
    const reqId = ++studentsReqRef.current;
    setLoadingStudents(true);
    attendanceApi
      .getReportStudents({
        ...(filters.academicYearId && { academicYearId: filters.academicYearId }),
        ...(filters.semesterId && { semesterId: filters.semesterId }),
        ...(filters.subjectId && { subjectId: filters.subjectId }),
        ...(filters.projectId && { projectId: filters.projectId }),
      })
      .then(({ data }) => {
        if (reqId !== studentsReqRef.current) return;
        const list = data || [];
        setReportStudents(list);
        if (filters.studentId && !list.some((s) => s.id === filters.studentId)) {
          setFilters((prev) => ({ ...prev, studentId: "" }));
        }
      })
      .catch(() => {
        if (reqId === studentsReqRef.current) setReportStudents([]);
      })
      .finally(() => {
        if (reqId === studentsReqRef.current) setLoadingStudents(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportType, filters.academicYearId, filters.semesterId, filters.subjectId, filters.projectId]);

  const loadReport = async () => {
    const reqId = ++reportReqRef.current;
    setLoading(true);
    setReportError("");
    setReport(null);
    try {
      const { data } = await attendanceApi.getReport(reportParams);
      if (reqId !== reportReqRef.current) return;
      setReport(data);
    } catch (err) {
      if (reqId !== reportReqRef.current) return;
      const msg = apiErrorMessage(err);
      setReportError(msg);
      toast.error(msg);
    } finally {
      if (reqId === reportReqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    loadReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportParams]);

  const handleExport = async (format) => {
    setExporting(true);
    try {
      await attendanceApi.exportReport({ ...reportParams, format });
      toast.success(`Exported ${format.toUpperCase()} report.`);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const allowedReports = isMentor
    ? REPORT_TYPES.filter((r) => ["meeting", "project", "student"].includes(r.value))
    : REPORT_TYPES;

  const allowedReportSubTypes = useMemo(() => {
    if (reportType === "review") {
      return [
        { value: "", label: "All Reviews" },
        { value: "REVIEW_1", label: "Review 1" },
        { value: "REVIEW_2", label: "Review 2" },
        { value: "FINAL_REVIEW", label: "Final Review" },
      ];
    }
    if (reportType === "meeting") {
      if (isMentor) return [{ value: "MENTOR_MEETING", label: "Mentor Meetings Only" }];
      if (isFaculty) return [{ value: "FACULTY_MEETING", label: "Faculty Meetings Only" }];
      return [
        { value: "", label: "All Meetings" },
        { value: "MENTOR_MEETING", label: "Mentor Meeting" },
        { value: "FACULTY_MEETING", label: "Faculty Meeting" },
      ];
    }
    if (reportType === "project" || reportType === "student") {
      if (isMentor) return [{ value: "MENTOR_MEETING", label: "Mentor Meetings Only" }];
      const opts = isFaculty
        ? PROJECT_TYPE_OPTIONS.filter((t) => t.value !== "MENTOR_MEETING")
        : PROJECT_TYPE_OPTIONS;
      return [
        { value: "", label: "All Authorized Types" },
        ...(reportType === "student" ? [{ value: "DAILY", label: "Daily Attendance" }] : []),
        ...opts,
      ];
    }
    return [];
  }, [reportType, isMentor, isFaculty]);

  return (
    <div>
      <div className="glass-card" style={{ padding: 16, marginBottom: 18 }}>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
          <div className="form-group">
            <label className="form-label">Report Type</label>
            <select
              className="form-input"
              value={reportType}
              onChange={(e) => handleReportTypeChange(e.target.value)}
            >
              {allowedReports.map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </select>
          </div>

          {!isMentor && (
            <>
              <div className="form-group">
                <label className="form-label">Academic Year</label>
                <select
                  className="form-input"
                  value={filters.academicYearId}
                  onChange={(e) => updateFilter("academicYearId", e.target.value)}
                >
                  <option value="">All Academic Years</option>
                  {years.map((y) => <option key={y.id} value={y.id}>{y.label}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Semester</label>
                <select
                  className="form-input"
                  value={filters.semesterId}
                  disabled={filteredSemesters.length === 0}
                  onChange={(e) => updateFilter("semesterId", e.target.value)}
                >
                  {filteredSemesters.length === 0 ? (
                    <option value="">No semesters for selected year</option>
                  ) : (
                    <>
                      <option value="">All Semesters</option>
                      {filteredSemesters.map((s) => (
                        <option key={s.id} value={s.id}>
                          {formatSemesterLabel(s, years, filters.academicYearId)}
                        </option>
                      ))}
                    </>
                  )}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Subject</label>
                <select
                  className="form-input"
                  value={filters.subjectId}
                  disabled={filteredSubjects.length === 0}
                  onChange={(e) => updateFilter("subjectId", e.target.value)}
                >
                  {filteredSubjects.length === 0 ? (
                    <option value="">No matching subjects</option>
                  ) : (
                    <>
                      <option value="">All Subjects</option>
                      {filteredSubjects.map((s) => <option key={s.id} value={s.id}>{s.code} - {s.name}</option>)}
                    </>
                  )}
                </select>
              </div>
            </>
          )}

          <div className="form-group">
            <label className="form-label">Project</label>
            <select
              className="form-input"
              value={filters.projectId}
              disabled={filteredProjects.length === 0}
              onChange={(e) => updateFilter("projectId", e.target.value)}
            >
              {filteredProjects.length === 0 ? (
                <option value="">No matching projects</option>
              ) : (
                <>
                  <option value="">All Projects</option>
                  {filteredProjects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                </>
              )}
            </select>
          </div>

          {reportType === "student" && (
            <div className="form-group">
              <label className="form-label">Student</label>
              <select
                className="form-input"
                value={filters.studentId}
                disabled={loadingStudents || reportStudents.length === 0}
                onChange={(e) => updateFilter("studentId", e.target.value)}
              >
                {loadingStudents ? (
                  <option value="">Loading students...</option>
                ) : reportStudents.length === 0 ? (
                  <option value="">No authorized students</option>
                ) : (
                  <>
                    <option value="">All Authorized Students</option>
                    {reportStudents.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.enrollmentNumber} — {s.name}
                      </option>
                    ))}
                  </>
                )}
              </select>
            </div>
          )}

          {allowedReportSubTypes.length > 0 && (
            <div className="form-group">
              <label className="form-label">Attendance Type</label>
              <select
                className="form-input"
                value={filters.attendanceType}
                onChange={(e) => updateFilter("attendanceType", e.target.value)}
              >
                {allowedReportSubTypes.map((opt) => (
                  <option key={opt.value || "ALL"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {reportType === "monthly" ? (
            <div className="form-group">
              <label className="form-label">Month</label>
              <input
                type="month"
                className="form-input"
                value={filters.month}
                onChange={(e) => updateFilter("month", e.target.value)}
              />
            </div>
          ) : (
            <>
              <div className="form-group">
                <label className="form-label">From Date (IST)</label>
                <input
                  type="date"
                  className="form-input"
                  value={filters.startDate}
                  onChange={(e) => updateFilter("startDate", e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">To Date (IST)</label>
                <input
                  type="date"
                  className="form-input"
                  value={filters.endDate}
                  onChange={(e) => updateFilter("endDate", e.target.value)}
                />
              </div>
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 mt-4">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={exporting || loading}
            onClick={() => handleExport("csv")}
          >
            <FileText size={15} /> Export CSV
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={exporting || loading}
            onClick={() => handleExport("xlsx")}
          >
            <FileSpreadsheet size={15} color="#22c55e" /> Export Excel
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={exporting || loading}
            onClick={() => handleExport("pdf")}
          >
            <FileText size={15} /> Export PDF
          </button>
        </div>
      </div>

      {report?.summary?.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginBottom: 16 }}>
          {report.summary.map((s) => (
            <StatBox key={s.label} label={s.label} value={s.value} color="var(--white)" />
          ))}
        </div>
      )}

      {reportError && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 14,
            borderColor: "rgba(239,68,68,0.35)",
            background: "rgba(239,68,68,0.08)",
            color: "#fca5a5",
            fontSize: "0.82rem",
          }}
        >
          {reportError}
        </div>
      )}

      <div className="glass-card" style={{ padding: 0, overflow: "hidden" }}>
        {loading ? (
          <div style={{ padding: 48, textAlign: "center" }}>
            <Loader2 size={22} className="spin" />
          </div>
        ) : !(report?.rows?.length) ? (
          <div style={{ padding: 36 }}>
            <EmptyState compact icon={BarChart2} title="No Records" message="No attendance records match the selected report filters." />
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table" style={{ width: "100%", margin: 0 }}>
              <thead>
                <tr>
                  {report.columns.map((c) => (
                    <th key={c.key}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row, idx) => (
                  <tr key={idx}>
                    {report.columns.map((c) => (
                      <td key={c.key} style={{ fontSize: "0.82rem" }}>{row[c.key] ?? "—"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function StatBox({ label, value, color }) {
  return (
    <div className="glass-card" style={{ padding: "14px 16px" }}>
      <div style={{ fontSize: "0.72rem", color: "var(--slate-400)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
        {label}
      </div>
      <div style={{ fontSize: "1.45rem", fontWeight: 700, color, marginTop: 4 }}>{value}</div>
    </div>
  );
}
