import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import {
  Trophy, Save, Loader2, Award, Lock, CheckCircle2, Download,
  Mail, Share2, Users, User, MessageSquare,
} from "lucide-react";
import { evaluationApi } from "../../services/index.js";
import { EVALUATION_REVIEWS } from "../../utils/constants.js";
import { apiErrorMessage, formatDateTime, formatPercent } from "../../utils/format.js";
import {
  EmptyState, SkeletonCard, ProgressBar, ConfirmationDialog, StatusBadge,
} from "../../components/ui/index.js";

/**
 * Enhanced review-wise evaluation workspace supporting:
 * - Multiple reviews per project (Review 1, Review 2, Final Review)
 * - Separate rubric criteria and maximum marks per review
 * - Team/Project criteria marking
 * - Individual student viva, contribution, individual criteria & private feedback
 * - Student privacy enforcement
 * - PDF downloads (Student & Project)
 * - Result publishing, email sharing, and manual WhatsApp sharing
 */
export default function EvaluationTab({ project, refetch, user }) {
  const canEvaluate = user?.role === "FACULTY" || user?.role === "ADMIN";
  const isStudent = user?.role === "STUDENT";
  const [searchParams] = useSearchParams();

  const initialReview = EVALUATION_REVIEWS.some((r) => r.key === searchParams.get("review"))
    ? searchParams.get("review")
    : "FINAL_REVIEW";

  const [reviewType, setReviewType] = useState(initialReview);
  const [sheet, setSheet] = useState(null);
  const [teamMarks, setTeamMarks] = useState({});
  const [studentEvals, setStudentEvals] = useState({});
  const [facultyRemarks, setFacultyRemarks] = useState("");
  const [mentorRemarks, setMentorRemarks] = useState("");
  const [activeStudentId, setActiveStudentId] = useState(null);
  const [activeSection, setActiveSection] = useState("team"); // 'team' | 'students'

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [savingFeedback, setSavingFeedback] = useState(false);
  const [sharing, setSharing] = useState(null);

  const reviewLabel =
    EVALUATION_REVIEWS.find((r) => r.key === reviewType)?.label || "Final Review";

  const load = async (targetReview = reviewType) => {
    setLoading(true);
    try {
      const { data } = await evaluationApi.forProject(project.id, targetReview);
      setSheet(data);

      // Populate existing team marks
      const existingTeam = {};
      (data.evaluation?.marks || []).forEach((m) => {
        existingTeam[m.criteriaId] = m.marksAwarded;
      });
      setTeamMarks(existingTeam);

      // Populate existing student evals
      const existingStudents = {};
      (data.evaluation?.studentEvaluations || []).forEach((se) => {
        const indMarks = {};
        (se.marks || []).forEach((sm) => {
          indMarks[sm.criteriaId] = sm.marksAwarded;
        });
        existingStudents[se.studentId] = {
          vivaMarks: se.vivaMarks ?? 0,
          contributionMarks: se.contributionMarks ?? 0,
          marks: indMarks,
          feedback: se.feedback || "",
        };
      });

      // Initialize default records for any missing project members
      const members = project.members || [];
      members.forEach((m) => {
        if (!existingStudents[m.studentId]) {
          existingStudents[m.studentId] = {
            vivaMarks: 0,
            contributionMarks: 0,
            marks: {},
            feedback: "",
          };
        }
      });
      setStudentEvals(existingStudents);

      if (members.length > 0 && !activeStudentId) {
        setActiveStudentId(isStudent ? user.id : members[0].studentId);
      }

      setFacultyRemarks(data.evaluation?.facultyRemarks || "");
      setMentorRemarks(data.evaluation?.mentorRemarks || "");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load(reviewType);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, reviewType]);

  const reviewSelector = (
    <div
      className="glass-card"
      style={{
        padding: "12px 16px",
        marginBottom: 16,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 10,
      }}
    >
      <div className="flex gap-2" style={{ flexWrap: "wrap" }}>
        {EVALUATION_REVIEWS.map((r) => {
          const summary = sheet?.reviewsSummary?.find((s) => s.reviewType === r.key);
          const isActive = reviewType === r.key;
          const badge = summary?.isPublished
            ? "Published"
            : summary?.exists && !isStudent
              ? "Draft"
              : null;

          return (
            <button
              key={r.key}
              type="button"
              className={`btn btn-sm ${isActive ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setReviewType(r.key)}
              style={{ gap: 8 }}
            >
              <span>{r.label}</span>
              {badge && (
                <span
                  style={{
                    fontSize: "0.65rem",
                    padding: "1px 6px",
                    borderRadius: 99,
                    background: summary?.isPublished
                      ? "rgba(34,197,94,0.22)"
                      : "rgba(234,179,8,0.22)",
                    color: summary?.isPublished ? "#4ade80" : "#facc15",
                  }}
                >
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div style={{ fontSize: "0.75rem", color: "var(--slate-400)" }}>
        {reviewType === "FINAL_REVIEW"
          ? "Final evaluation marks project as Completed upon publish"
          : "Intermediate review — publishing shares results without closing the project"}
      </div>
    </div>
  );

  if (loading) {
    return (
      <div>
        {reviewSelector}
        <SkeletonCard height={320} />
      </div>
    );
  }

  // Student privacy view: unpublished
  if (isStudent && sheet?.isPublished === false) {
    return (
      <div>
        {reviewSelector}
        <div className="glass-card" style={{ padding: 32, textAlign: "center" }}>
          <div
            style={{
              width: 60,
              height: 60,
              borderRadius: "50%",
              background: "rgba(59,130,246,0.12)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              margin: "0 auto 16px",
            }}
          >
            <Lock size={26} color="var(--blue-400)" />
          </div>
          <h3 style={{ fontSize: "1.2rem", fontWeight: 700, marginBottom: 8 }}>
            {reviewLabel} In Progress
          </h3>
          <p style={{ color: "var(--slate-400)", fontSize: "0.875rem", maxWidth: 440, margin: "0 auto" }}>
            Faculty and mentors are currently conducting {reviewLabel.toLowerCase()}. Your individual
            evaluation, private comments, and grade report will appear here once published.
          </p>
        </div>
      </div>
    );
  }

  if (!sheet?.criteria?.length) {
    return (
      <div>
        {reviewSelector}
        <div className="glass-card">
          <EmptyState
            icon={Trophy}
            title={`No marking scheme configured for ${reviewLabel}`}
            message={`"${project.subject?.name}" has no ${reviewLabel} rubric criteria yet. An admin can configure them under Subjects → Marking Scheme.`}
          />
        </div>
      </div>
    );
  }

  const isPublished = Boolean(sheet.isPublished || sheet.evaluation?.isPublished);
  const locked = isPublished || !canEvaluate;

  const teamCriteria = (sheet.criteria || []).filter((c) => c.scope === "TEAM" || !c.scope);
  const individualCriteria = (sheet.criteria || []).filter((c) => c.scope === "INDIVIDUAL");

  const teamTotal = teamCriteria.reduce((sum, c) => sum + (Number(teamMarks[c.id]) || 0), 0);
  const maxTotal = sheet.maxTotal || 100;

  // Selected student score computation
  const curStudentData = studentEvals[activeStudentId] || { vivaMarks: 0, contributionMarks: 0, marks: {}, feedback: "" };
  const curStudentIndCritTotal = individualCriteria.reduce(
    (sum, c) => sum + (Number(curStudentData.marks?.[c.id]) || 0),
    0
  );
  const selectedStudentTotal = Math.min(
    maxTotal,
    teamTotal + Number(curStudentData.vivaMarks || 0) + Number(curStudentData.contributionMarks || 0) + curStudentIndCritTotal
  );
  const selectedStudentPct = maxTotal > 0 ? (selectedStudentTotal / maxTotal) * 100 : 0;
  const selectedStudentGrade = gradeFor(selectedStudentPct);

  const save = async (publish) => {
    // Format student evaluations payload
    const members = project.members || [];
    const formattedStudentEvals = members.map((m) => {
      const se = studentEvals[m.studentId] || {};
      return {
        studentId: m.studentId,
        vivaMarks: Number(se.vivaMarks) || 0,
        contributionMarks: Number(se.contributionMarks) || 0,
        feedback: se.feedback || "",
        marks: individualCriteria.map((c) => ({
          criteriaId: c.id,
          marksAwarded: Number(se.marks?.[c.id]) || 0,
        })),
      };
    });

    const payload = {
      reviewType,
      teamMarks: teamCriteria.map((c) => ({
        criteriaId: c.id,
        marksAwarded: Number(teamMarks[c.id]) || 0,
      })),
      studentEvaluations: formattedStudentEvals,
      facultyRemarks,
      mentorRemarks,
      publish,
      complete: publish,
    };

    if (publish) setPublishing(true);
    else setSaving(true);

    try {
      await evaluationApi.submit(project.id, payload);
      toast.success(
        publish
          ? `${reviewLabel} results published! All team members have been notified.`
          : `${reviewLabel} draft marks saved.`
      );
      await load(reviewType);
      refetch();
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSaving(false);
      setPublishing(false);
    }
  };

  const handleSavePrivateFeedback = async () => {
    if (!activeStudentId) return;
    const text = curStudentData.feedback || "";
    if (!text.trim()) {
      toast.error("Please enter a private feedback comment before saving.");
      return;
    }
    setSavingFeedback(true);
    try {
      const { data } = await evaluationApi.updatePrivateFeedback(project.id, activeStudentId, {
        reviewType,
        feedback: text,
      });
      toast.success(data.message || "Private feedback saved.");
      await load(reviewType);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSavingFeedback(false);
    }
  };

  const handleDownloadStudentPdf = (studentId) => {
    evaluationApi.downloadStudentPdf(project.id, studentId || activeStudentId, reviewType);
  };

  const handleDownloadProjectPdf = () => {
    evaluationApi.downloadProjectPdf(project.id, reviewType);
  };

  const handleShareTeamResult = async () => {
    setSharing("team-whatsapp");
    try {
      // 1. Download official full Project Evaluation PDF
      try {
        await evaluationApi.downloadProjectPdf(project.id, reviewType);
      } catch (pdfErr) {
        console.warn("Could not download project PDF:", pdfErr);
      }

      // 2. Build Team WhatsApp message with scores of all members
      const members = project.members || [];
      const studentScores = members
        .map((m, idx) => {
          const se =
            sheet.evaluation?.studentEvaluations?.find((s) => s.studentId === m.studentId) ||
            studentEvals[m.studentId];
          return `${idx + 1}. *${m.student.name}* (${m.student.enrollmentNumber || ""}): ${se?.totalMarks ?? 0} marks (${se?.percentage ?? 0}%, Grade: ${se?.grade || "—"})`;
        })
        .join("\n");

      const shareText =
        `🎓 *Official ${reviewLabel} Team Evaluation Report*\n\n` +
        `*Project:* ${project.title}\n` +
        `*Subject:* ${project.subject?.name || "Academic Project"}\n` +
        `*Review:* ${reviewLabel}\n\n` +
        `*Team Assessment Summary:*\n${studentScores}\n\n` +
        `*Faculty Remarks:* ${sheet.evaluation?.facultyRemarks || facultyRemarks || "Completed successfully."}\n\n` +
        `📎 _Official Team Evaluation PDF has been downloaded to attach._`;

      // 3. Find Team Lead phone or first available phone
      const lead = members.find((m) => m.isLead) || members[0];
      const phone = lead?.student?.mobile;
      const cleanPhone = phone
        ? String(phone).replace(/\D/g, "").length === 10
          ? "91" + String(phone).replace(/\D/g, "")
          : String(phone).replace(/\D/g, "")
        : "";

      const url = cleanPhone
        ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(shareText)}`
        : `https://wa.me/?text=${encodeURIComponent(shareText)}`;

      window.open(url, "_blank", "noopener,noreferrer");
      toast.success("Team Evaluation PDF downloaded & WhatsApp opened! Drop PDF into chat to share.");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSharing(null);
    }
  };

  const handleShareResult = async (channel, studentId) => {
    const sid = studentId || activeStudentId;
    setSharing(channel);
    try {
      if (channel === "whatsapp") {
        // Automatically download student's official evaluation PDF for attaching in WhatsApp
        try {
          await evaluationApi.downloadStudentPdf(project.id, sid, reviewType);
        } catch (pdfErr) {
          console.warn("Could not auto-trigger PDF download:", pdfErr);
        }
      }
      const { data } = await evaluationApi.shareStudentResult(project.id, sid, {
        channel,
        reviewType,
      });
      if (channel === "whatsapp" && data.whatsAppUrl) {
        window.open(data.whatsAppUrl, "_blank", "noopener,noreferrer");
        toast.success("Student PDF downloaded & WhatsApp opened! Drop PDF into chat to share.");
      } else {
        toast.success("Result shared via email successfully.");
      }
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSharing(null);
    }
  };

  return (
    <div>
      {reviewSelector}
      <div className="split-grid">
      {/* Mark sheet area */}
      <div className="glass-card" style={{ padding: 24 }}>
        <div className="flex items-center justify-between mb-4" style={{ flexWrap: "wrap", gap: 10 }}>
          <div>
            <h3 style={{ fontSize: "1.05rem", fontWeight: 700 }}>{reviewLabel} — Mark Sheet</h3>
            <p style={{ fontSize: "0.78rem", color: "var(--slate-500)" }}>
              {project.subject?.name} · Maximum {maxTotal} Marks
            </p>
          </div>

          <div className="flex items-center gap-2">
            {isPublished && (
              <StatusBadge tone="green" label="Published" size="sm" icon={CheckCircle2} />
            )}
            {!isStudent && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleDownloadProjectPdf}
                title="Download Team Evaluation Report"
              >
                <Download size={13} />
                Team PDF
              </button>
            )}
          </div>
        </div>

        {/* Section Tabs: Team Marks vs Individual Students */}
        {!isStudent && (
          <div className="flex gap-2 mb-4" style={{ borderBottom: "1px solid rgba(255,255,255,0.08)", paddingBottom: 10 }}>
            <button
              type="button"
              className={`btn btn-sm ${activeSection === "team" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveSection("team")}
            >
              <Users size={14} />
              Team Criteria ({teamCriteria.length})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${activeSection === "students" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveSection("students")}
            >
              <User size={14} />
              Individual Students ({project.members?.length || 0})
            </button>
          </div>
        )}

        {/* ── Section 1: Team Criteria ────────────────────────────────────── */}
        {(!isStudent && activeSection === "team") && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--purple-400)" }}>
              Common Team Rubrics
            </div>
            {teamCriteria.map((criterion) => {
              const awarded = Number(teamMarks[criterion.id]) || 0;
              const ratio = criterion.maxMarks ? (awarded / criterion.maxMarks) * 100 : 0;

              return (
                <div key={criterion.id}>
                  <div className="flex items-center justify-between gap-3" style={{ marginBottom: 6 }}>
                    <div>
                      <div style={{ fontSize: "0.875rem", fontWeight: 600, color: "var(--white)" }}>
                        {criterion.name}
                      </div>
                      {criterion.description && (
                        <div style={{ fontSize: "0.72rem", color: "var(--slate-500)" }}>
                          {criterion.description}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <input
                        className="form-input"
                        type="number"
                        min={0}
                        max={criterion.maxMarks}
                        step={0.5}
                        disabled={locked}
                        value={teamMarks[criterion.id] ?? ""}
                        placeholder="0"
                        onChange={(e) =>
                          setTeamMarks((m) => ({ ...m, [criterion.id]: e.target.value }))
                        }
                        style={{ width: 76, textAlign: "center", padding: "7px 8px" }}
                      />
                      <span style={{ fontSize: "0.8125rem", color: "var(--slate-500)" }}>
                        / {criterion.maxMarks}
                      </span>
                    </div>
                  </div>
                  <ProgressBar value={ratio} height={5} />
                </div>
              );
            })}
          </div>
        )}

        {/* ── Section 2: Individual Students ──────────────────────────────── */}
        {(isStudent || activeSection === "students") && (
          <div>
            {/* Student Selector pills (if faculty) */}
            {!isStudent && project.members?.length > 1 && (
              <div className="flex gap-2 mb-4" style={{ flexWrap: "wrap" }}>
                {project.members.map((m) => (
                  <button
                    key={m.studentId}
                    type="button"
                    className={`btn btn-sm ${activeStudentId === m.studentId ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => setActiveStudentId(m.studentId)}
                  >
                    {m.student.name}
                  </button>
                ))}
              </div>
            )}

            <div style={{ background: "rgba(255,255,255,0.03)", padding: 16, borderRadius: 12, marginBottom: 16 }}>
              <div style={{ fontSize: "0.875rem", fontWeight: 700, color: "var(--white)", marginBottom: 12 }}>
                Individual Assessment for {project.members?.find((m) => m.studentId === activeStudentId)?.student?.name || "Student"}
              </div>

              {/* Viva Marks */}
              <div className="flex items-center justify-between mb-3">
                <div>
                  <div style={{ fontSize: "0.8125rem", fontWeight: 600 }}>Individual Viva & Defense</div>
                  <div style={{ fontSize: "0.7rem", color: "var(--slate-500)" }}>Personal presentation and question-answering</div>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    className="form-input"
                    type="number"
                    min={0}
                    step={0.5}
                    disabled={locked}
                    value={curStudentData.vivaMarks ?? 0}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentEvals((prev) => ({
                        ...prev,
                        [activeStudentId]: { ...prev[activeStudentId], vivaMarks: val },
                      }));
                    }}
                    style={{ width: 76, textAlign: "center", padding: "6px" }}
                  />
                  <span style={{ fontSize: "0.8rem", color: "var(--slate-500)" }}>marks</span>
                </div>
              </div>

              {/* Contribution Marks */}
              <div className="flex items-center justify-between mb-3">
                <div>
                  <div style={{ fontSize: "0.8125rem", fontWeight: 600 }}>Individual Contribution</div>
                  <div style={{ fontSize: "0.7rem", color: "var(--slate-500)" }}>Code committed, effort and weekly consistency</div>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    className="form-input"
                    type="number"
                    min={0}
                    step={0.5}
                    disabled={locked}
                    value={curStudentData.contributionMarks ?? 0}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentEvals((prev) => ({
                        ...prev,
                        [activeStudentId]: { ...prev[activeStudentId], contributionMarks: val },
                      }));
                    }}
                    style={{ width: 76, textAlign: "center", padding: "6px" }}
                  />
                  <span style={{ fontSize: "0.8rem", color: "var(--slate-500)" }}>marks</span>
                </div>
              </div>

              {/* Individual criteria if configured */}
              {individualCriteria.map((crit) => (
                <div key={crit.id} className="flex items-center justify-between mb-3">
                  <div>
                    <div style={{ fontSize: "0.8125rem", fontWeight: 600 }}>{crit.name}</div>
                    <div style={{ fontSize: "0.7rem", color: "var(--slate-500)" }}>{crit.description}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      className="form-input"
                      type="number"
                      min={0}
                      max={crit.maxMarks}
                      step={0.5}
                      disabled={locked}
                      value={curStudentData.marks?.[crit.id] ?? 0}
                      onChange={(e) => {
                        const val = e.target.value;
                        setStudentEvals((prev) => ({
                          ...prev,
                          [activeStudentId]: {
                            ...prev[activeStudentId],
                            marks: { ...(prev[activeStudentId]?.marks || {}), [crit.id]: val },
                          },
                        }));
                      }}
                      style={{ width: 76, textAlign: "center", padding: "6px" }}
                    />
                    <span style={{ fontSize: "0.8rem", color: "var(--slate-500)" }}>/ {crit.maxMarks}</span>
                  </div>
                </div>
              ))}

              {/* Individual private feedback */}
              <div style={{ marginTop: 12 }}>
                <div className="flex items-center justify-between mb-1">
                  <label className="form-label" style={{ fontSize: "0.75rem", marginBottom: 0 }}>
                    Private Faculty Feedback (visible only to this student)
                  </label>
                  {canEvaluate && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={savingFeedback}
                      onClick={handleSavePrivateFeedback}
                      title="Save or update private comment for this student with audit log"
                    >
                      {savingFeedback ? <Loader2 size={12} className="spin" /> : <MessageSquare size={12} />}
                      Save Private Comment
                    </button>
                  )}
                </div>
                <textarea
                  className="form-input"
                  rows={2}
                  disabled={!canEvaluate}
                  placeholder="Private feedback specifically for this student (other teammates cannot see this)."
                  value={curStudentData.feedback || ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    setStudentEvals((prev) => ({
                      ...prev,
                      [activeStudentId]: { ...prev[activeStudentId], feedback: val },
                    }));
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {/* Remarks section */}
        <div style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,0.07)" }}>
          <div className="form-group mb-3">
            <label className="form-label">Faculty Overall Remarks</label>
            <textarea
              className="form-input"
              rows={2}
              disabled={locked}
              placeholder="Overall evaluation assessment of the project."
              value={facultyRemarks}
              onChange={(e) => setFacultyRemarks(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Mentor Remarks</label>
            <textarea
              className="form-input"
              rows={2}
              disabled={locked}
              placeholder="Mentor's evaluation notes."
              value={mentorRemarks}
              onChange={(e) => setMentorRemarks(e.target.value)}
            />
          </div>
        </div>

        {/* Action buttons */}
        {canEvaluate && !isPublished && (
          <div className="flex gap-2" style={{ marginTop: 20, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => save(false)}
              disabled={saving || publishing}
            >
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
              Save draft
            </button>
            <PublishButton
              onPublish={() => save(true)}
              busy={publishing}
              reviewType={reviewType}
              reviewLabel={reviewLabel}
              total={selectedStudentTotal}
              maxTotal={maxTotal}
            />
          </div>
        )}

        {isPublished && (
          <div
            className="flex items-center justify-between"
            style={{
              marginTop: 20,
              padding: "12px 16px",
              borderRadius: 11,
              background: "rgba(34,197,94,0.08)",
              border: "1px solid rgba(34,197,94,0.22)",
              fontSize: "0.8125rem",
              color: "var(--green-400)",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <div className="flex items-center gap-2">
              <Lock size={14} />
              Published on {formatDateTime(sheet.evaluation?.publishedAt || sheet.evaluation?.completedAt)} — Final marks.
            </div>

            <div className="flex gap-2" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleDownloadStudentPdf(activeStudentId)}
                title="Download this student's individual grade card PDF"
              >
                <Download size={13} />
                Student PDF
              </button>
              {!isStudent && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleDownloadProjectPdf}
                  title="Download complete project report with all team members"
                >
                  <Download size={13} />
                  Team PDF
                </button>
              )}

              {canEvaluate && (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={sharing !== null}
                    onClick={() => handleShareResult("email")}
                    title="Email Result to Selected Student"
                  >
                    <Mail size={13} />
                    Email
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={sharing !== null}
                    onClick={() => handleShareResult("whatsapp")}
                    title="Share this student's result & download their PDF"
                    style={{ borderColor: "rgba(34,197,94,0.4)", color: "#4ade80", fontWeight: 600 }}
                  >
                    <Share2 size={13} />
                    Share Student on WhatsApp
                  </button>
                  {project.members?.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={sharing !== null}
                      onClick={handleShareTeamResult}
                      title="Share entire team's evaluation summary & download Team PDF"
                      style={{ borderColor: "rgba(59,130,246,0.4)", color: "#60a5fa", fontWeight: 600 }}
                    >
                      <Share2 size={13} />
                      Share Team on WhatsApp
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}


      </div>

      {/* Result summary card */}
      <div className="glass-card" style={{ padding: 24, textAlign: "center" }}>
        <div
          style={{
            width: 66,
            height: 66,
            margin: "0 auto 16px",
            borderRadius: "50%",
            background: "rgba(124,58,237,0.14)",
            border: "1px solid rgba(124,58,237,0.28)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Award size={28} color="var(--purple-400)" />
        </div>

        <div
          style={{
            fontSize: "2.4rem",
            fontWeight: 800,
            lineHeight: 1,
            background: "var(--gradient-glow)",
            WebkitBackgroundClip: "text",
            WebkitTextFillColor: "transparent",
            backgroundClip: "text",
          }}
        >
          {selectedStudentTotal}
        </div>
        <div style={{ fontSize: "0.8125rem", color: "var(--slate-400)", marginTop: 4 }}>
          out of {maxTotal} marks
        </div>

        <div style={{ margin: "20px 0" }}>
          <ProgressBar value={selectedStudentPct} height={8} />
        </div>

        <div className="stat-row">
          <span className="stat-row-label">Percentage</span>
          <span className="stat-row-value">{formatPercent(selectedStudentPct, 1)}</span>
        </div>
        <div className="stat-row">
          <span className="stat-row-label">Letter Grade</span>
          <span className="stat-row-value" style={{ color: "var(--purple-400)", fontSize: "1rem" }}>
            {selectedStudentGrade}
          </span>
        </div>
        <div className="stat-row">
          <span className="stat-row-label">Common Team Marks</span>
          <span className="stat-row-value">{teamTotal}</span>
        </div>
        <div className="stat-row">
          <span className="stat-row-label">Viva & Contribution</span>
          <span className="stat-row-value">
            {Number(curStudentData.vivaMarks || 0) + Number(curStudentData.contributionMarks || 0)}
          </span>
        </div>
        <div className="stat-row">
          <span className="stat-row-label">Status</span>
          <span className="stat-row-value">{isPublished ? "Published" : "Draft"}</span>
        </div>

        {/* Quick PDF download for student */}
        {isStudent && isPublished && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ width: "100%", marginTop: 20 }}
            onClick={() => handleDownloadStudentPdf(user.id)}
          >
            <Download size={14} />
            Download My {reviewLabel} Sheet (PDF)
          </button>
        )}
      </div>
    </div>
    </div>
  );
}

function PublishButton({ onPublish, busy, reviewType, reviewLabel }) {
  const [confirming, setConfirming] = useState(false);

  return (
    <>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => setConfirming(true)}
        disabled={busy}
      >
        {busy ? <Loader2 size={15} className="spin" /> : <Trophy size={15} />}
        Publish {reviewLabel}
      </button>

      <ConfirmationDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={async () => {
          setConfirming(false);
          await onPublish();
        }}
        tone="primary"
        title={`Publish ${reviewLabel} marks?`}
        message={
          reviewType === "FINAL_REVIEW"
            ? "Students will be notified via email & in-app, official PDF reports will become available, and the project status will change to COMPLETED."
            : `Students will be notified of their ${reviewLabel} results and PDF reports will become available. Project will remain active for subsequent reviews.`
        }
        confirmLabel={`Publish ${reviewLabel}`}
      />
    </>
  );
}

function gradeFor(percentage) {
  if (percentage >= 90) return "A+";
  if (percentage >= 80) return "A";
  if (percentage >= 70) return "B+";
  if (percentage >= 60) return "B";
  if (percentage >= 50) return "C";
  if (percentage >= 40) return "D";
  return "F";
}
