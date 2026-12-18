const nodemailer = require("nodemailer");
const { env } = require("../config/env");

let transporter = null;
let testTransporterOverride = null;

// Daily SMTP counter to respect Gmail free-tier sending limits (~500/day)
let dailyCounter = { dateKey: new Date().toISOString().slice(0, 10), count: 0 };

function resetDailyCounterIfNeeded() {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyCounter.dateKey !== today) {
    dailyCounter = { dateKey: today, count: 0 };
  }
}

function getDailySentCount() {
  resetDailyCounterIfNeeded();
  return dailyCounter.count;
}

function _setTransporterForTest(mockTransporter) {
  testTransporterOverride = mockTransporter;
  transporter = mockTransporter;
}

function _resetEmailStateForTest() {
  testTransporterOverride = null;
  transporter = null;
  dailyCounter = { dateKey: new Date().toISOString().slice(0, 10), count: 0 };
}

function getTransporter() {
  if (testTransporterOverride) return testTransporterOverride;
  if (transporter) return transporter;
  if (!env.smtp.enabled) return null; // email disabled in local/demo mode
  transporter = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.port === 465,
    pool: true,
    maxConnections: 2,
    rateDelta: 1000,
    rateLimit: env.smtp.ratePerSecond || 2,
    auth: { user: env.smtp.user, pass: env.smtp.pass },
  });
  return transporter;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Shared shell so every SAPMS email looks like it came from the same product. */
function layout({ heading, body, ctaLabel, ctaUrl }) {
  return `
  <div style="background:#f1f5f9;padding:32px 0;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 16px rgba(15,23,42,0.08);">
      <div style="background:linear-gradient(135deg,#0a1628 0%,#7c3aed 100%);padding:28px 32px;">
        <div style="color:#ffffff;font-size:20px;font-weight:800;letter-spacing:0.05em;">SAPMS</div>
        <div style="color:rgba(255,255,255,0.75);font-size:12px;margin-top:2px;">
          Smart Academic Project Management System
        </div>
      </div>
      <div style="padding:32px;">
        <h1 style="margin:0 0 16px;font-size:19px;color:#0f172a;">${escapeHtml(heading)}</h1>
        <div style="font-size:14px;line-height:1.65;color:#475569;">${body}</div>
        ${
          ctaUrl
            ? `<div style="margin-top:28px;">
                 <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#3b82f6);color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:10px;font-size:14px;font-weight:600;">
                   ${escapeHtml(ctaLabel || "Open SAPMS")}
                 </a>
               </div>`
            : ""
        }
      </div>
      <div style="padding:18px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#94a3b8;">
        Track Every Project. Every Week. Every Milestone. &middot; ICT Department
      </div>
    </div>
  </div>`;
}

/**
 * Send email via Nodemailer SMTP with explicit delivery confirmation,
 * test-environment safety guard, and daily rate-limit protection.
 */
async function sendMail({ to, subject, heading, body, ctaLabel, ctaUrl, isHtmlBody = true }) {
  if (!to) {
    return { skipped: true, reason: "Missing recipient email address" };
  }

  // Never send real external emails during automated tests unless a mock transporter is injected
  if ((env.isTest || env.externalNotificationsDisabled) && !testTransporterOverride) {
    return { skipped: true, reason: "External email delivery disabled in test mode" };
  }

  const t = getTransporter();
  if (!t) {
    console.log(`[email disabled] To: ${to} | ${subject}${ctaUrl ? ` | ${ctaUrl}` : ""}`);
    return { skipped: true, reason: "SMTP disabled or not configured" };
  }

  resetDailyCounterIfNeeded();
  if (dailyCounter.count >= env.smtp.dailyLimit) {
    return {
      failed: true,
      retryable: true,
      error: `Daily email provider limit (${env.smtp.dailyLimit}) reached`,
    };
  }

  const safeBody = isHtmlBody ? body : `<p>${escapeHtml(body)}</p>`;

  try {
    const info = await t.sendMail({
      from: env.smtp.from,
      to,
      subject,
      html: layout({ heading: heading || subject, body: safeBody, ctaLabel, ctaUrl }),
    });

    if (!info || (!info.messageId && (!Array.isArray(info.accepted) || info.accepted.length === 0))) {
      return {
        failed: true,
        retryable: true,
        error: "SMTP server did not confirm message acceptance",
      };
    }

    dailyCounter.count += 1;
    return {
      success: true,
      messageId: info.messageId || `accepted:${Date.now()}`,
      accepted: info.accepted || [to],
    };
  } catch (err) {
    console.error(`Failed to send email to ${to}:`, err.message);
    return {
      failed: true,
      retryable: true,
      error: err.message || "SMTP delivery failed",
    };
  }
}

// ── Reusable Email Templates ──────────────────────────────────────────────

const templates = {
  activation: ({ name, activationLink }) => ({
    subject: "Your SAPMS student account is ready",
    heading: `Welcome, ${name}`,
    body: `<p>An account has been created for you on the Smart Academic Project Management System.</p>
           <p>Set your own password to activate it. This link is single-use and expires in 7 days.</p>`,
    ctaLabel: "Activate my account",
    ctaUrl: activationLink,
  }),

  weeklyReminder: ({ name, weekNumber, projectTitle, dueLabel, link }) => ({
    subject: `Week ${weekNumber} progress is due ${dueLabel}`,
    heading: `Your Week ${weekNumber} submission is due ${dueLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Your weekly progress for <strong>${escapeHtml(projectTitle)}</strong> has not been submitted yet.
           Remember to attach evidence — a screenshot, GitHub link or demo URL.</p>`,
    ctaLabel: "Submit progress",
    ctaUrl: link,
  }),

  pendingReviews: ({ name, count, link }) => ({
    subject: `${count} weekly submission${count === 1 ? "" : "s"} awaiting your review`,
    heading: `${count} submission${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} your review`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Students are waiting on your feedback before they can move forward.</p>`,
    ctaLabel: "Review submissions",
    ctaUrl: link,
  }),

  atRiskDigest: ({ name, count, link }) => ({
    subject: `${count} project${count === 1 ? " is" : "s are"} currently at risk`,
    heading: `${count} project${count === 1 ? " is" : "s are"} falling behind`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Actual progress has dropped meaningfully below the expected pace for these projects.
           Early intervention is usually enough to bring them back on track.</p>`,
    ctaLabel: "View at-risk projects",
    ctaUrl: link,
  }),

  statusChange: ({ name, title, message, link }) => ({
    subject: title,
    heading: title,
    body: `<p>Hi ${escapeHtml(name)},</p><p>${escapeHtml(message)}</p>`,
    ctaLabel: "Open in SAPMS",
    ctaUrl: link,
  }),

  ideaEvent: ({ name, projectTitle, statusLabel, comments, link }) => ({
    subject: `Project Idea ${statusLabel}: ${projectTitle}`,
    heading: `Project Idea ${statusLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Project <strong>${escapeHtml(projectTitle)}</strong> idea status: <strong>${escapeHtml(statusLabel)}</strong>.</p>
           ${comments ? `<p>Comments: ${escapeHtml(comments)}</p>` : ""}`,
    ctaLabel: "View Project Idea",
    ctaUrl: link,
  }),

  mentorAssigned: ({ name, projectTitle, mentorName, link }) => ({
    subject: `Mentor Assigned: ${projectTitle}`,
    heading: "Project Mentor Assigned",
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p><strong>${escapeHtml(mentorName)}</strong> has been assigned as mentor for <strong>${escapeHtml(projectTitle)}</strong>.</p>`,
    ctaLabel: "Open Project Workspace",
    ctaUrl: link,
  }),

  progressEvent: ({ name, projectTitle, weekNumber, statusLabel, reviewerRole, link }) => ({
    subject: `Week ${weekNumber} Progress ${statusLabel}: ${projectTitle}`,
    heading: `Week ${weekNumber} Progress ${statusLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Week ${escapeHtml(weekNumber)} progress for <strong>${escapeHtml(projectTitle)}</strong> (${escapeHtml(reviewerRole || "Update")}): <strong>${escapeHtml(statusLabel)}</strong>.</p>
           <p>Sign in to SAPMS to view full review comments and milestone impact.</p>`,
    ctaLabel: "View Weekly Progress",
    ctaUrl: link,
  }),

  documentEvent: ({ name, projectTitle, docType, version, statusLabel, link }) => ({
    subject: `${docType} (v${version}) ${statusLabel}: ${projectTitle}`,
    heading: `Document ${statusLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Document <strong>${escapeHtml(docType)} (v${escapeHtml(version)})</strong> for <strong>${escapeHtml(projectTitle)}</strong> is now <strong>${escapeHtml(statusLabel)}</strong>.</p>`,
    ctaLabel: "Open Documents",
    ctaUrl: link,
  }),

  meetingEvent: ({ name, title, projectTitle, scheduledAtLabel, locationLabel, actionLabel, reason, link }) => ({
    subject: `Meeting ${actionLabel}: ${title}`,
    heading: `Meeting ${actionLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p><strong>${escapeHtml(title)}</strong> for <strong>${escapeHtml(projectTitle)}</strong> has been ${escapeHtml(actionLabel.toLowerCase())}.</p>
           ${scheduledAtLabel ? `<p><strong>Schedule:</strong> ${escapeHtml(scheduledAtLabel)}</p>` : ""}
           ${locationLabel ? `<p><strong>Location / Link:</strong> ${escapeHtml(locationLabel)}</p>` : ""}
           ${reason ? `<p><strong>Note:</strong> ${escapeHtml(reason)}</p>` : ""}`,
    ctaLabel: "View Meeting Details",
    ctaUrl: link,
  }),

  presentationEvent: ({ name, title, projectTitle, scheduledAtLabel, venue, actionLabel, link }) => ({
    subject: `Presentation / Review ${actionLabel}: ${title}`,
    heading: `Presentation / Review ${actionLabel}`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p><strong>${escapeHtml(title)}</strong> for <strong>${escapeHtml(projectTitle)}</strong> (${escapeHtml(actionLabel)}).</p>
           ${scheduledAtLabel ? `<p><strong>Date &amp; Time:</strong> ${escapeHtml(scheduledAtLabel)}</p>` : ""}
           ${venue ? `<p><strong>Venue:</strong> ${escapeHtml(venue)}</p>` : ""}`,
    ctaLabel: "View Schedule",
    ctaUrl: link,
  }),

  milestoneReminder: ({ name, milestoneTitle, projectTitle, dueDateLabel, link }) => ({
    subject: `Milestone Deadline Approaching: ${milestoneTitle}`,
    heading: "Milestone Deadline Reminder",
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Milestone <strong>${escapeHtml(milestoneTitle)}</strong> for <strong>${escapeHtml(projectTitle)}</strong> is due on <strong>${escapeHtml(dueDateLabel)}</strong>.</p>`,
    ctaLabel: "Open Timeline",
    ctaUrl: link,
  }),

  evaluationPublished: ({ name, projectTitle, reviewLabel, link }) => ({
    subject: `${reviewLabel} Results Published: ${projectTitle}`,
    heading: `${reviewLabel} Results Published`,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Your official <strong>${escapeHtml(reviewLabel)}</strong> evaluation results for <strong>${escapeHtml(projectTitle)}</strong> have been published.</p>
           <p>For confidentiality, please sign in to SAPMS using the button below to view your individual marks, private feedback, and downloadable grade sheet PDF.</p>`,
    ctaLabel: "View My Result in SAPMS",
    ctaUrl: link,
  }),

  privateFeedback: ({ name, projectTitle, reviewLabel, link }) => ({
    subject: `${reviewLabel}: New Private Feedback Available`,
    heading: "Private Faculty Feedback Updated",
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>Your faculty guide added or updated private feedback for your <strong>${escapeHtml(reviewLabel)}</strong> evaluation on <strong>${escapeHtml(projectTitle)}</strong>.</p>
           <p>Sign in to SAPMS to read your private comment securely.</p>`,
    ctaLabel: "Read Private Feedback",
    ctaUrl: link,
  }),

  announcement: ({ name, title, message, senderName, link }) => ({
    subject: `Announcement: ${title}`,
    heading: title,
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p>${escapeHtml(message)}</p>
           ${senderName ? `<p style="font-size:12px;color:#64748b;">— Sent by ${escapeHtml(senderName)}</p>` : ""}`,
    ctaLabel: "Open SAPMS",
    ctaUrl: link,
  }),

  attendanceAlert: ({ name, subjectName, dateLabel, statusLabel, alertReason, link }) => ({
    subject: `Attendance Update: ${subjectName || "SAPMS"}`,
    heading: "Attendance Notification",
    body: `<p>Hi ${escapeHtml(name)},</p>
           <p><strong>Context:</strong> ${escapeHtml(subjectName || "Academic Session")}</p>
           ${dateLabel ? `<p><strong>Date / Time (IST):</strong> ${escapeHtml(dateLabel)}</p>` : ""}
           ${statusLabel ? `<p><strong>Status:</strong> ${escapeHtml(statusLabel)}</p>` : ""}
           ${alertReason ? `<p>${escapeHtml(alertReason)}</p>` : ""}`,
    ctaLabel: "View My Attendance",
    ctaUrl: link,
  }),
};

/** Send one of the named templates above. */
function sendTemplate(templateName, to, data) {
  const build = templates[templateName];
  if (!build) throw new Error(`Unknown email template: ${templateName}`);
  return sendMail({ to, ...build(data), isHtmlBody: true });
}

module.exports = {
  sendMail,
  sendTemplate,
  templates,
  escapeHtml,
  getDailySentCount,
  _setTransporterForTest,
  _resetEmailStateForTest,
};
