import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  UserCheck,
  Calendar,
  BookOpen,
  FolderKanban,
  FileSpreadsheet,
  FileText,
  ShieldCheck,
  ShieldAlert,
  Loader2,
  History,
} from "lucide-react";
import { attendanceApi } from "../../services/index.js";
import { apiErrorMessage } from "../../utils/format.js";
import { ATTENDANCE_STATUS_META } from "../../utils/constants.js";
import { PageHeader, StatusBadge, EmptyState } from "../../components/ui/index.js";

export default function StudentAttendance() {
  const [filters, setFilters] = useState({
    subjectId: "",
    attendanceType: "ALL",
    startDate: "",
    endDate: "",
  });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const loadReqRef = useRef(0);

  const load = async () => {
    const reqId = ++loadReqRef.current;
    setLoading(true);
    setError("");
    try {
      const params = {
        ...(filters.subjectId && { subjectId: filters.subjectId }),
        ...(filters.attendanceType !== "ALL" && { attendanceType: filters.attendanceType }),
        ...(filters.startDate && { startDate: filters.startDate }),
        ...(filters.endDate && { endDate: filters.endDate }),
      };
      const { data: res } = await attendanceApi.getMy(params);
      if (reqId !== loadReqRef.current) return;
      setData(res);
    } catch (err) {
      if (reqId !== loadReqRef.current) return;
      const msg = apiErrorMessage(err);
      setError(msg);
      toast.error(msg);
    } finally {
      if (reqId === loadReqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  const downloadReport = async (format) => {
    setDownloading(true);
    try {
      await attendanceApi.exportReport({
        reportType: "student",
        format,
        ...(filters.subjectId && { subjectId: filters.subjectId }),
        ...(filters.attendanceType !== "ALL" && { attendanceType: filters.attendanceType }),
        ...(filters.startDate && { startDate: filters.startDate }),
        ...(filters.endDate && { endDate: filters.endDate }),
      });
      toast.success(`Downloaded attendance ${format.toUpperCase()} report.`);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setDownloading(false);
    }
  };

  const daily = data?.dailySummary || {};
  const proj = data?.projectSummary || {};
  const reviews = data?.reviewSummary || {};
  const meetings = data?.meetingSummary || {};
  const eligibility = data?.eligibility || {};
  const subjects = data?.subjectBreakdown || [];
  const history = data?.history || [];

  const formatPct = (stats) => (stats?.hasRecords ? `${stats.percentage}%` : "No Records");

  return (
    <div style={{ maxWidth: 1200, margin: "0 auto", paddingBottom: 60 }}>
      <PageHeader
        icon={UserCheck}
        title="My Attendance"
        subtitle="Read-only view of your daily subject attendance, project review attendance, and mentor/faculty meetings (IST)."
        actions={
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={downloading || loading}
              onClick={() => downloadReport("xlsx")}
            >
              <FileSpreadsheet size={15} color="#22c55e" /> Excel
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={downloading || loading}
              onClick={() => downloadReport("pdf")}
            >
              <FileText size={15} /> Download PDF
            </button>
          </div>
        }
      />

      {/* Eligibility & Policy Status */}
      {!loading && (
        <div
          className="glass-card"
          style={{
            padding: "12px 16px",
            marginBottom: 18,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            borderColor: eligibility.isEligibleForIdea ? "rgba(34,197,94,0.3)" : "rgba(239,68,68,0.35)",
          }}
        >
          <div className="flex items-center gap-3">
            {eligibility.isEligibleForIdea ? (
              <ShieldCheck size={19} color="#22c55e" />
            ) : (
              <ShieldAlert size={19} color="#ef4444" />
            )}
            <div style={{ fontSize: "0.85rem" }}>
              <strong>
                Idea Submission Eligibility:{" "}
                {eligibility.attendanceEnabled && eligibility.minRequired > 0
                  ? eligibility.isEligibleForIdea
                    ? "Eligible"
                    : `Blocked (Requires ${eligibility.minRequired}% Daily Attendance)`
                  : "Eligible (Optional / Not Restricted)"}
              </strong>
              <span style={{ color: "var(--slate-400)", marginLeft: 10 }}>
                Leave policy: {eligibility.leavePolicy || "EXCLUDE"} · Daily and Project percentages are calculated separately.
                {Array.isArray(eligibility.projectEligibility) && eligibility.projectEligibility.length > 0 && (
                  <>
                    {" "}
                    Project subject check:{" "}
                    {eligibility.projectEligibility
                      .map(
                        (pe) =>
                          `${pe.projectTitle} (${pe.subjectCode}: ${pe.hasRecords ? `${pe.percentage}%` : "No Records"})`
                      )
                      .join(", ")}
                    .
                  </>
                )}
              </span>
            </div>
          </div>
          <span className="badge badge-gray">Time Zone: {data?.timeZone || "Asia/Kolkata"}</span>
        </div>
      )}

      {/* Filters */}
      <div className="glass-card" style={{ padding: 14, marginBottom: 18 }}>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
          <div className="form-group">
            <label className="form-label">Subject</label>
            <select
              className="form-input"
              value={filters.subjectId}
              onChange={(e) => setFilters((f) => ({ ...f, subjectId: e.target.value }))}
            >
              <option value="">All Subjects</option>
              {subjects.map((sb) => (
                <option key={sb.subject.id} value={sb.subject.id}>
                  {sb.subject.code} - {sb.subject.name}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">Attendance Type</label>
            <select
              className="form-input"
              value={filters.attendanceType}
              onChange={(e) => setFilters((f) => ({ ...f, attendanceType: e.target.value }))}
            >
              <option value="ALL">All (Daily &amp; Project)</option>
              <option value="DAILY">Daily Attendance</option>
              <option value="REVIEW_1">Review 1</option>
              <option value="REVIEW_2">Review 2</option>
              <option value="FINAL_REVIEW">Final Review</option>
              <option value="MENTOR_MEETING">Mentor Meeting</option>
              <option value="FACULTY_MEETING">Faculty Meeting</option>
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">From Date (IST)</label>
            <div className="flex items-center gap-2">
              <Calendar size={15} color="var(--slate-400)" />
              <input
                type="date"
                className="form-input"
                value={filters.startDate}
                onChange={(e) => setFilters((f) => ({ ...f, startDate: e.target.value }))}
              />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">To Date (IST)</label>
            <input
              type="date"
              className="form-input"
              value={filters.endDate}
              onChange={(e) => setFilters((f) => ({ ...f, endDate: e.target.value }))}
            />
          </div>
        </div>
      </div>

      {error && (
        <div
          className="glass-card"
          style={{
            padding: "10px 14px",
            marginBottom: 16,
            borderColor: "rgba(239,68,68,0.35)",
            background: "rgba(239,68,68,0.08)",
            color: "#fca5a5",
            fontSize: "0.84rem",
          }}
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="glass-card" style={{ padding: 48, textAlign: "center" }}>
          <Loader2 size={24} className="spin" />
        </div>
      ) : (
        <>
          {/* Separate Daily vs Project KPIs */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 20 }}>
            <div className="glass-card" style={{ padding: 18 }}>
              <div className="flex items-center gap-2" style={{ fontSize: "0.75rem", color: "var(--slate-400)", textTransform: "uppercase" }}>
                <BookOpen size={14} /> Daily Subject Attendance
              </div>
              <div style={{ fontSize: "1.6rem", fontWeight: 800, color: daily.hasRecords ? "var(--white)" : "var(--slate-400)", marginTop: 6 }}>
                {formatPct(daily)}
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--slate-400)", marginTop: 6 }}>
                Sessions: {daily.totalSessions || 0} · Present: <strong style={{ color: "#22c55e" }}>{daily.presentCount || 0}</strong> · Absent: <strong style={{ color: "#ef4444" }}>{daily.absentCount || 0}</strong> · Leave: <strong style={{ color: "#f59e0b" }}>{daily.leaveCount || 0}</strong>
              </div>
            </div>

            <div className="glass-card" style={{ padding: 18 }}>
              <div className="flex items-center gap-2" style={{ fontSize: "0.75rem", color: "var(--slate-400)", textTransform: "uppercase" }}>
                <FolderKanban size={14} /> Project Sessions (Combined)
              </div>
              <div style={{ fontSize: "1.6rem", fontWeight: 800, color: proj.hasRecords ? "var(--purple-400)" : "var(--slate-400)", marginTop: 6 }}>
                {formatPct(proj)}
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--slate-400)", marginTop: 6 }}>
                Sessions: {proj.totalSessions || 0} · Present: <strong style={{ color: "#22c55e" }}>{proj.presentCount || 0}</strong> · Absent: <strong style={{ color: "#ef4444" }}>{proj.absentCount || 0}</strong> · Leave: <strong style={{ color: "#f59e0b" }}>{proj.leaveCount || 0}</strong>
              </div>
            </div>

            <div className="glass-card" style={{ padding: 18 }}>
              <div style={{ fontSize: "0.75rem", color: "var(--slate-400)", textTransform: "uppercase" }}>
                Project Review Attendance
              </div>
              <div style={{ fontSize: "1.6rem", fontWeight: 800, color: reviews.hasRecords ? "var(--blue-400)" : "var(--slate-400)", marginTop: 6 }}>
                {formatPct(reviews)}
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--slate-400)", marginTop: 6 }}>
                Review 1 / 2 / Final · Marked: {reviews.totalSessions || 0} · Present: {reviews.presentCount || 0}
              </div>
            </div>

            <div className="glass-card" style={{ padding: 18 }}>
              <div style={{ fontSize: "0.75rem", color: "var(--slate-400)", textTransform: "uppercase" }}>
                Meeting Attendance
              </div>
              <div style={{ fontSize: "1.6rem", fontWeight: 800, color: meetings.hasRecords ? "#22c55e" : "var(--slate-400)", marginTop: 6 }}>
                {formatPct(meetings)}
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--slate-400)", marginTop: 6 }}>
                Mentor &amp; Faculty Meetings · Marked: {meetings.totalSessions || 0} · Present: {meetings.presentCount || 0}
              </div>
            </div>
          </div>

          {/* Subject-Wise Daily Breakdown */}
          <div className="glass-card" style={{ padding: 0, overflow: "hidden", marginBottom: 22 }}>
            <div style={{ padding: "14px 18px", borderBottom: "1px solid rgba(255,255,255,0.06)", fontWeight: 700 }}>
              Subject-Wise Daily Attendance Breakdown
            </div>
            {subjects.length === 0 ? (
              <div style={{ padding: 28 }}>
                <EmptyState compact icon={BookOpen} title="No Records" message="No enrolled subjects or daily attendance records found." />
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table" style={{ width: "100%", margin: 0 }}>
                  <thead>
                    <tr>
                      <th>Subject</th>
                      <th style={{ textAlign: "center" }}>Marked Sessions</th>
                      <th style={{ textAlign: "center" }}>Present</th>
                      <th style={{ textAlign: "center" }}>Absent</th>
                      <th style={{ textAlign: "center" }}>Approved Leave</th>
                      <th>Daily %</th>
                      <th style={{ textAlign: "center" }}>Idea Eligibility</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subjects.map((sb) => (
                      <tr key={sb.subject.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{sb.subject.code} - {sb.subject.name}</div>
                        </td>
                        <td style={{ textAlign: "center" }}>{sb.totalSessions}</td>
                        <td style={{ textAlign: "center", color: "#22c55e", fontWeight: 600 }}>{sb.presentCount}</td>
                        <td style={{ textAlign: "center", color: "#ef4444", fontWeight: 600 }}>{sb.absentCount}</td>
                        <td style={{ textAlign: "center", color: "#f59e0b", fontWeight: 600 }}>{sb.leaveCount}</td>
                        <td style={{ fontWeight: 700 }}>
                          {sb.hasRecords ? `${sb.percentage}%` : <span style={{ color: "var(--slate-400)" }}>No Records</span>}
                        </td>
                        <td style={{ textAlign: "center" }}>
                          {!sb.hasRecords ? (
                            <StatusBadge tone="gray" label="No Records" size="sm" />
                          ) : sb.eligible ? (
                            <StatusBadge tone="green" label="Eligible" size="sm" />
                          ) : (
                            <StatusBadge tone="red" label={`Below ${eligibility.minRequired}%`} size="sm" />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Personal Attendance History */}
          <div className="glass-card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ padding: "14px 18px", borderBottom: "1px solid rgba(255,255,255,0.06)", fontWeight: 700 }}>
              Attendance History
            </div>
            {history.length === 0 ? (
              <div style={{ padding: 32 }}>
                <EmptyState compact icon={History} title="No Records" message="No daily, review, or meeting attendance records have been recorded yet." />
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table" style={{ width: "100%", margin: 0 }}>
                  <thead>
                    <tr>
                      <th>Date / Time (IST)</th>
                      <th>Category</th>
                      <th>Subject / Project Session</th>
                      <th>Status</th>
                      <th>Remarks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((item) => {
                      const meta = ATTENDANCE_STATUS_META[item.status] || { label: item.status, tone: "gray" };
                      return (
                        <tr key={`${item.recordKind}-${item.id}`}>
                          <td style={{ fontSize: "0.82rem", whiteSpace: "nowrap" }}>{item.dateTimeLabel}</td>
                          <td><span className="badge badge-purple">{item.attendanceTypeLabel}</span></td>
                          <td style={{ fontSize: "0.82rem" }}>
                            <div>{item.project ? item.project.title : `${item.subject?.code || ""} - ${item.subject?.name || ""}`}</div>
                            <div style={{ fontSize: "0.72rem", color: "var(--slate-400)" }}>{item.eventTitle}</div>
                          </td>
                          <td><StatusBadge tone={meta.tone} label={meta.label} size="sm" /></td>
                          <td style={{ fontSize: "0.8rem", color: "var(--slate-300)" }}>{item.remarks || "—"}</td>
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
    </div>
  );
}
