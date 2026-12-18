import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import {
  Bell, CheckCheck, Filter, Send, Activity, RefreshCw, RotateCcw,
  Megaphone, CheckCircle2, AlertTriangle, Clock, SkipForward, Loader2,
} from "lucide-react";
import { notificationApi, subjectApi, projectApi } from "../../services/index.js";
import { useApi } from "../../hooks/useApi.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useSocket } from "../../hooks/useSocket.js";
import { NOTIFICATION_TONE, STATUS_TONE_HEX } from "../../utils/constants.js";
import {
  timeAgo, formatDateTime, humanize, apiErrorMessage, resolveNotificationLink,
} from "../../utils/format.js";
import {
  PageHeader, EmptyState, SkeletonTable, Tabs, Modal, DataTable, SearchBar, StatusBadge,
} from "../../components/ui/index.js";

const STATUS_BADGE = {
  QUEUED: { tone: "blue", label: "Queued", icon: Clock },
  PENDING: { tone: "yellow", label: "Pending", icon: Clock },
  SENT: { tone: "green", label: "Sent", icon: CheckCircle2 },
  FAILED: { tone: "red", label: "Failed", icon: AlertTriangle },
  SKIPPED: { tone: "gray", label: "Skipped", icon: SkipForward },
};

export default function Notifications() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const socket = useSocket();
  const isAdmin = user?.role === "ADMIN";
  const canAnnounce = user?.role === "ADMIN" || user?.role === "FACULTY";

  const { data, loading, setData, refetch } = useApi(() => notificationApi.list(), [], {
    initialData: [],
  });

  const [tab, setTab] = useState("all");
  const [marking, setMarking] = useState(false);
  const [announceOpen, setAnnounceOpen] = useState(false);

  // Real-time Socket.IO sync on Notifications page
  useEffect(() => {
    if (!socket) return undefined;
    const onNotification = (payload) => {
      if (!payload) return;
      setData((prev) => {
        const list = Array.isArray(prev) ? prev : prev?.notifications || [];
        if (payload.id && list.some((n) => n.id === payload.id)) return prev;
        const updated = [payload, ...list];
        return Array.isArray(prev) ? updated : { ...prev, notifications: updated };
      });
    };
    const onRead = ({ ids } = {}) => {
      setData((prev) => {
        const list = Array.isArray(prev) ? prev : prev?.notifications || [];
        const idSet = new Set(ids || []);
        const updated = list.map((n) =>
          !ids || ids.length === 0 || idSet.has(n.id) ? { ...n, isRead: true } : n
        );
        return Array.isArray(prev) ? updated : { ...prev, notifications: updated };
      });
    };
    socket.on("notification", onNotification);
    socket.on("notifications:read", onRead);
    return () => {
      socket.off("notification", onNotification);
      socket.off("notifications:read", onRead);
    };
  }, [socket, setData]);

  const allItems = Array.isArray(data) ? data : data?.notifications || [];
  const unreadCount = allItems.filter((n) => !n.isRead).length;

  const items = useMemo(() => {
    return tab === "unread" ? allItems.filter((n) => !n.isRead) : allItems;
  }, [allItems, tab]);

  const markAllRead = async () => {
    const ids = allItems.filter((n) => !n.isRead).map((n) => n.id);
    if (!ids.length) return;

    setMarking(true);
    setData((prev) => {
      const list = Array.isArray(prev) ? prev : prev?.notifications || [];
      const updated = list.map((n) => ({ ...n, isRead: true }));
      return Array.isArray(prev) ? updated : { ...prev, notifications: updated };
    });

    try {
      await notificationApi.markRead(ids);
      toast.success("All notifications marked as read.");
    } catch (err) {
      toast.error(apiErrorMessage(err));
      refetch();
    } finally {
      setMarking(false);
    }
  };

  const open = (notification) => {
    if (!notification.isRead) {
      setData((prev) => {
        const list = Array.isArray(prev) ? prev : prev?.notifications || [];
        const updated = list.map((n) => (n.id === notification.id ? { ...n, isRead: true } : n));
        return Array.isArray(prev) ? updated : { ...prev, notifications: updated };
      });
      notificationApi.markRead([notification.id]).catch(() => {});
    }
    const target = resolveNotificationLink(notification.link, user?.role);
    if (target) navigate(target);
  };

  const tabs = [
    { key: "all", label: "All", icon: Bell, badge: allItems.length },
    { key: "unread", label: "Unread", icon: Filter, badge: unreadCount },
    ...(isAdmin ? [{ key: "deliveries", label: "Delivery Dashboard", icon: Activity }] : []),
  ];

  return (
    <>
      <PageHeader
        icon={Bell}
        title="Notifications"
        subtitle="Real-time alerts, reminders, announcements and multi-channel delivery logs."
        crumbs={[{ label: "Notifications" }]}
        actions={
          <div className="flex gap-2" style={{ flexWrap: "wrap" }}>
            {canAnnounce && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setAnnounceOpen(true)}
              >
                <Megaphone size={14} />
                Send Announcement
              </button>
            )}
            {tab !== "deliveries" && unreadCount > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={markAllRead}
                disabled={marking}
              >
                <CheckCheck size={14} />
                Mark all read
              </button>
            )}
          </div>
        }
      />

      <Tabs active={tab} onChange={setTab} tabs={tabs} />

      {tab === "deliveries" && isAdmin ? (
        <AdminDeliveryDashboard />
      ) : loading ? (
        <SkeletonTable rows={6} cols={2} />
      ) : !items.length ? (
        <div className="glass-card">
          <EmptyState
            icon={Bell}
            title={tab === "unread" ? "Nothing unread" : "No notifications yet"}
            message="You'll be told here when an idea is reviewed, a submission needs attention, or a project starts falling behind."
          />
        </div>
      ) : (
        <div className="glass-card" style={{ overflow: "hidden" }}>
          {items.map((notification) => {
            const tone = NOTIFICATION_TONE[notification.type] || "gray";
            const color = STATUS_TONE_HEX[tone];

            return (
              <button
                key={notification.id}
                type="button"
                onClick={() => open(notification)}
                style={{
                  width: "100%",
                  textAlign: "left",
                  display: "flex",
                  gap: 14,
                  padding: "16px 20px",
                  borderBottom: "1px solid rgba(255,255,255,0.04)",
                  background: notification.isRead ? "transparent" : "rgba(124,58,237,0.05)",
                  transition: "background 150ms",
                  cursor: notification.link ? "pointer" : "default",
                }}
              >
                <span
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: 11,
                    flexShrink: 0,
                    background: `${color}1f`,
                    border: `1px solid ${color}33`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Bell size={16} color={color} />
                </span>

                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      marginBottom: 3,
                      flexWrap: "wrap",
                    }}
                  >
                    <span
                      style={{
                        fontSize: "0.875rem",
                        fontWeight: notification.isRead ? 500 : 700,
                        color: "var(--white)",
                      }}
                    >
                      {notification.title}
                    </span>
                    <span className={`badge badge-${tone}`} style={{ fontSize: "0.58rem", padding: "2px 7px" }}>
                      {humanize(notification.type)}
                    </span>
                    {!notification.isRead && <span className="notif-dot" />}
                  </span>

                  <span
                    style={{
                      display: "block",
                      fontSize: "0.8125rem",
                      color: "var(--slate-400)",
                      lineHeight: 1.55,
                    }}
                  >
                    {notification.body}
                  </span>

                  <span
                    style={{
                      display: "block",
                      fontSize: "0.7rem",
                      color: "var(--slate-500)",
                      marginTop: 5,
                    }}
                    title={formatDateTime(notification.createdAt)}
                  >
                    {timeAgo(notification.createdAt)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {announceOpen && (
        <AnnouncementModal
          isAdmin={isAdmin}
          onClose={() => setAnnounceOpen(false)}
          onSent={() => {
            setAnnounceOpen(false);
            refetch();
          }}
        />
      )}
    </>
  );
}

/* ────────────────────────────────────────────────────────────────────────── */

function AdminDeliveryDashboard() {
  const [rows, setRows] = useState([]);
  const [counts, setCounts] = useState({ QUEUED: 0, PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 0 });
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [batchBusy, setBatchBusy] = useState(false);

  const [filters, setFilters] = useState({
    search: "",
    status: "",
    channel: "",
    notificationType: "",
  });

  const load = async (activeFilters = filters) => {
    setLoading(true);
    try {
      const params = {
        limit: 50,
        ...(activeFilters.search && { search: activeFilters.search }),
        ...(activeFilters.status && { status: activeFilters.status }),
        ...(activeFilters.channel && { channel: activeFilters.channel }),
        ...(activeFilters.notificationType && { notificationType: activeFilters.notificationType }),
      };
      const { data } = await notificationApi.deliveries(params);
      setRows(data.data || data.items || []);
      setCounts(data.counts || { QUEUED: 0, PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 0 });
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.status, filters.channel, filters.notificationType]);

  const handleRetry = async (item, force = false) => {
    setBusyId(item.id);
    try {
      const { data } = await notificationApi.retryDelivery(item.id, { force });
      toast.success(data.message || "Delivery retried.");
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryAllFailed = async () => {
    setBatchBusy(true);
    try {
      const { data } = await notificationApi.retryAllFailed();
      toast.success(data.message || `Retried ${data.retried} failed deliveries.`);
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleRunReminders = async () => {
    setBatchBusy(true);
    try {
      const { data } = await notificationApi.runReminders();
      toast.success(
        `Reminders checked: ${data.presentationReminders24h + data.presentationReminders1h} presentations, ${data.meetingReminders24h + data.meetingReminders1h} meetings, ${data.milestoneRemindersSent} milestones.`
      );
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const columns = [
    {
      key: "createdAt",
      label: "Date & Time",
      width: 155,
      render: (d) => (
        <div style={{ fontSize: "0.75rem" }}>
          <div style={{ color: "var(--white)", fontWeight: 500 }}>{formatDateTime(d.createdAt)}</div>
          <div style={{ color: "var(--slate-500)", fontSize: "0.68rem" }}>
            Attempts: {d.attempts ?? 0}/{d.maxRetries ?? 3}
          </div>
        </div>
      ),
    },
    {
      key: "recipient",
      label: "Recipient",
      render: (d) => (
        <div style={{ minWidth: 0 }}>
          <div className="truncate" style={{ fontWeight: 600, color: "var(--white)", fontSize: "0.8125rem" }}>
            {d.recipientName || d.recipient}
          </div>
          <div className="truncate" style={{ fontSize: "0.7rem", color: "var(--slate-500)" }}>
            {d.recipient} {d.recipientRole ? `· ${d.recipientRole}` : ""}
          </div>
        </div>
      ),
    },
    {
      key: "notificationType",
      label: "Type / Title",
      render: (d) => (
        <div style={{ minWidth: 0 }}>
          <div className="flex items-center gap-1" style={{ flexWrap: "wrap", marginBottom: 2 }}>
            <span className="badge badge-purple" style={{ fontSize: "0.62rem" }}>
              {humanize(d.notificationType || "GENERAL")}
            </span>
            {d.reviewType && (
              <span className="badge badge-blue" style={{ fontSize: "0.62rem" }}>
                {humanize(d.reviewType)}
              </span>
            )}
          </div>
          <div className="truncate" style={{ fontSize: "0.75rem", color: "var(--slate-400)" }}>
            {d.title || "—"}
          </div>
        </div>
      ),
    },
    {
      key: "channel",
      label: "Channel",
      width: 105,
      render: (d) => (
        <span className="badge badge-gray" style={{ fontSize: "0.68rem" }}>
          {d.channel}
        </span>
      ),
    },
    {
      key: "status",
      label: "Status",
      width: 115,
      render: (d) => {
        const cfg = STATUS_BADGE[d.status] || { tone: "gray", label: d.status, icon: Clock };
        return <StatusBadge tone={cfg.tone} label={cfg.label} size="sm" icon={cfg.icon} />;
      },
    },
    {
      key: "error",
      label: "Failure / Skip Reason",
      render: (d) => (
        <span style={{ fontSize: "0.73rem", color: d.status === "FAILED" ? "var(--red-400)" : "var(--slate-400)" }}>
          {d.error || (d.providerMessageId ? `Confirmed: ${d.providerMessageId}` : "—")}
        </span>
      ),
    },
    {
      key: "actions",
      label: "Actions",
      align: "right",
      width: 160,
      sortable: false,
      render: (d) => (
        <div className="flex gap-1 justify-end">
          {(d.status === "FAILED" || d.status === "SKIPPED" || d.status === "QUEUED") && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyId === d.id}
              onClick={() => handleRetry(d, false)}
              title="Retry delivery"
            >
              {busyId === d.id ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
              Retry
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busyId === d.id}
            onClick={() => handleRetry(d, true)}
            title="Authorized Admin Resend"
          >
            <Send size={12} />
            Resend
          </button>
        </div>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Summary KPI Row */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 }}>
        {[
          { label: "Queued", value: (counts.QUEUED || 0) + (counts.PENDING || 0), color: "#60a5fa" },
          { label: "Sent (Confirmed)", value: counts.SENT || 0, color: "#4ade80" },
          { label: "Failed", value: counts.FAILED || 0, color: "#f87171" },
          { label: "Skipped", value: counts.SKIPPED || 0, color: "#94a3b8" },
        ].map((card) => (
          <div key={card.label} className="glass-card" style={{ padding: 16 }}>
            <div style={{ fontSize: "0.75rem", color: "var(--slate-400)", fontWeight: 600 }}>
              {card.label}
            </div>
            <div style={{ fontSize: "1.6rem", fontWeight: 800, color: card.color, marginTop: 4 }}>
              {card.value}
            </div>
          </div>
        ))}
      </div>

      {/* Filters & Admin Actions */}
      <div className="toolbar" style={{ flexWrap: "wrap", gap: 10 }}>
        <SearchBar
          value={filters.search}
          onChange={(val) => setFilters((f) => ({ ...f, search: val }))}
          onSearch={() => load(filters)}
          placeholder="Search recipient, title or key…"
        />
        <select
          className="form-input"
          style={{ width: 140 }}
          value={filters.channel}
          onChange={(e) => setFilters((f) => ({ ...f, channel: e.target.value }))}
        >
          <option value="">All Channels</option>
          <option value="IN_APP">In-App</option>
          <option value="EMAIL">Email</option>
          <option value="WHATSAPP">WhatsApp</option>
          <option value="SMS">SMS</option>
        </select>
        <select
          className="form-input"
          style={{ width: 135 }}
          value={filters.status}
          onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
        >
          <option value="">All Statuses</option>
          <option value="QUEUED">Queued</option>
          <option value="SENT">Sent</option>
          <option value="FAILED">Failed</option>
          <option value="SKIPPED">Skipped</option>
        </select>
        <select
          className="form-input"
          style={{ width: 185 }}
          value={filters.notificationType}
          onChange={(e) => setFilters((f) => ({ ...f, notificationType: e.target.value }))}
        >
          <option value="">All Event Types</option>
          <option value="MARKS_PUBLISHED">Marks Published</option>
          <option value="PRIVATE_FEEDBACK">Private Feedback</option>
          <option value="MEETING_SCHEDULED">Meeting Scheduled</option>
          <option value="MEETING_REMINDER">Meeting Reminder</option>
          <option value="PRESENTATION_SCHEDULED">Presentation Scheduled</option>
          <option value="PRESENTATION_REMINDER">Presentation Reminder</option>
          <option value="DEADLINE_APPROACHING">Milestone Deadline</option>
          <option value="WEEKLY_PROGRESS_REMINDER">Weekly Reminder</option>
          <option value="PROJECT_AT_RISK">At Risk</option>
          <option value="PROJECT_DELAYED">Delayed</option>
          <option value="ANNOUNCEMENT">Announcement</option>
        </select>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => load(filters)}
          disabled={loading}
        >
          <RefreshCw size={13} />
          Refresh
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={handleRetryAllFailed}
          disabled={batchBusy}
        >
          <RotateCcw size={13} />
          Retry Failed
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={handleRunReminders}
          disabled={batchBusy}
        >
          <Clock size={13} />
          Run Reminders
        </button>
      </div>

      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        emptyIcon={Activity}
        emptyTitle="No notification delivery records"
        emptyMessage="Multi-channel notification attempts will appear here with provider confirmation details."
      />
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────────────── */

function AnnouncementModal({ isAdmin, onClose, onSent }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [targetRole, setTargetRole] = useState(isAdmin ? "ALL" : "PROJECT");
  const [subjectId, setSubjectId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [sendEmail, setSendEmail] = useState(true);
  const [subjects, setSubjects] = useState([]);
  const [projects, setProjects] = useState([]);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    Promise.allSettled([subjectApi.list(), projectApi.list({ limit: 100 })]).then(([s, p]) => {
      if (s.status === "fulfilled") setSubjects(Array.isArray(s.value.data) ? s.value.data : []);
      if (p.status === "fulfilled") setProjects(p.value.data?.projects || []);
    });
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setSending(true);
    try {
      const payload = {
        title,
        body,
        targetRole,
        sendEmail,
        ...(targetRole === "SUBJECT" && subjectId && { subjectId }),
        ...(targetRole === "PROJECT" && projectId && { projectId }),
      };
      const { data } = await notificationApi.sendAnnouncement(payload);
      toast.success(data.message || "Announcement sent.");
      onSent();
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Send Important Announcement"
      subtitle="Deliver instant In-App & optional Email announcements to authorized recipients."
      width={560}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="announce-form" className="btn btn-primary" disabled={sending}>
            {sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
            {sending ? "Sending…" : "Send Announcement"}
          </button>
        </>
      }
    >
      <form id="announce-form" onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="form-group">
          <label className="form-label">Target Audience</label>
          <select
            className="form-input"
            value={targetRole}
            onChange={(e) => setTargetRole(e.target.value)}
          >
            {isAdmin && (
              <>
                <option value="ALL">All Active Users &amp; Students</option>
                <option value="STUDENTS">All Students</option>
                <option value="FACULTY">All Faculty</option>
                <option value="MENTORS">All Mentors</option>
              </>
            )}
            <option value="SUBJECT">Students in Subject</option>
            <option value="PROJECT">Specific Project Team</option>
          </select>
        </div>

        {targetRole === "SUBJECT" && (
          <div className="form-group">
            <label className="form-label">Subject</label>
            <select
              className="form-input"
              required
              value={subjectId}
              onChange={(e) => setSubjectId(e.target.value)}
            >
              <option value="">Select subject…</option>
              {subjects.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.code})
                </option>
              ))}
            </select>
          </div>
        )}

        {targetRole === "PROJECT" && (
          <div className="form-group">
            <label className="form-label">Project</label>
            <select
              className="form-input"
              required
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">Select project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="form-group">
          <label className="form-label">Announcement Title</label>
          <input
            className="form-input"
            required
            placeholder="e.g. Review 1 Schedule Update"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div className="form-group">
          <label className="form-label">Message</label>
          <textarea
            className="form-input"
            rows={4}
            required
            placeholder="Important details for recipients…"
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>

        <label className="flex items-center gap-2" style={{ fontSize: "0.8125rem", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={sendEmail}
            onChange={(e) => setSendEmail(e.target.checked)}
            style={{ width: 15, height: 15, accentColor: "var(--purple-500)" }}
          />
          Also send via Email (Nodemailer SMTP)
        </label>
      </form>
    </Modal>
  );
}
