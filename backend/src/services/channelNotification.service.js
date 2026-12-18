const https = require("https");
const prisma = require("../config/prisma");
const { env } = require("../config/env");
const { sendMail, sendTemplate } = require("./email.service");
const { notifyUser, notifyStudent } = require("./notification.service");

const RETRY_BACKOFF_MINUTES = [5, 15, 45];
const STALE_QUEUED_MINUTES = 5;
const CANCELLED_PREFIX = "[CANCELLED]";

function isCancelledError(errorText) {
  return typeof errorText === "string" && errorText.startsWith(CANCELLED_PREFIX);
}

function formatCancelledError(reason = "Cancelled or rescheduled") {
  const clean = String(reason || "Cancelled or rescheduled").trim();
  return clean.startsWith(CANCELLED_PREFIX) ? clean : `${CANCELLED_PREFIX} ${clean}`;
}

/**
 * Clean phone number to digits only (with country code, e.g. 919876543210).
 */
function normalizePhone(phone) {
  if (!phone) return "";
  let digits = String(phone).replace(/\D/g, "");
  if (digits.length === 10) {
    digits = "91" + digits; // Default India if 10 digits
  }
  return digits;
}

/**
 * Generate manual WhatsApp Web/App share link as zero-cost default / fallback.
 */
function getManualWhatsAppShareUrl({ phone, message }) {
  const clean = normalizePhone(phone);
  const text = encodeURIComponent(message || "");
  return clean ? `https://wa.me/${clean}?text=${text}` : `https://wa.me/?text=${text}`;
}

/**
 * Load runtime notification settings from SystemSetting (with env defaults).
 */
async function getNotificationRuntimeConfig() {
  try {
    const rows = await prisma.systemSetting.findMany({
      where: {
        key: {
          in: [
            "EMAIL_NOTIFICATIONS_ENABLED",
            "WHATSAPP_MODE",
            "WHATSAPP_CLOUD_ENABLED",
          ],
        },
      },
    });
    const map = {};
    for (const r of rows) map[r.key] = r.value;

    const emailEnabled =
      map.EMAIL_NOTIFICATIONS_ENABLED !== undefined
        ? map.EMAIL_NOTIFICATIONS_ENABLED !== "false"
        : true;
    const whatsappMode = (map.WHATSAPP_MODE || env.whatsapp.mode || "manual").toLowerCase();
    const whatsappCloudEnabled =
      map.WHATSAPP_CLOUD_ENABLED !== undefined
        ? map.WHATSAPP_CLOUD_ENABLED === "true" && env.whatsapp.enabled
        : env.whatsapp.enabled;

    return {
      emailEnabled: emailEnabled && env.smtp.enabled,
      whatsappMode,
      whatsappCloudEnabled,
    };
  } catch {
    return {
      emailEnabled: env.smtp.enabled,
      whatsappMode: env.whatsapp.mode || "manual",
      whatsappCloudEnabled: env.whatsapp.enabled,
    };
  }
}

/**
 * Send official WhatsApp message via Meta Cloud API using approved templates
 * (or explicit text only when cloudEnabled + recipient consent are confirmed).
 * Disabled by default; never triggers billable calls in test mode.
 */
function sendWhatsAppApi({ to, message, templateName, templateLang, templateParams = [], whatsappConsent = false, runtimeConfig }) {
  return new Promise((resolve) => {
    const cloudActive =
      runtimeConfig?.whatsappCloudEnabled !== undefined
        ? runtimeConfig.whatsappCloudEnabled
        : env.whatsapp.enabled;

    if ((env.isTest || env.externalNotificationsDisabled) && !global.__SAPMS_ALLOW_MOCK_WA__) {
      return resolve({ skipped: true, reason: "External WhatsApp delivery disabled in test mode" });
    }

    if (!cloudActive || !env.whatsapp.cloudEnabled) {
      return resolve({ skipped: true, reason: "WhatsApp Cloud API disabled (manual wa.me mode active)" });
    }

    if (!env.whatsapp.phoneNumberId || !env.whatsapp.accessToken) {
      return resolve({ skipped: true, reason: "WhatsApp Cloud API credentials not configured" });
    }

    if (!whatsappConsent) {
      return resolve({ skipped: true, reason: "Recipient has not granted WhatsApp notification consent" });
    }

    const recipient = normalizePhone(to);
    if (!recipient) {
      return resolve({ skipped: true, reason: "Invalid recipient phone number" });
    }

    const bodyObj = templateName
      ? {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: recipient,
          type: "template",
          template: {
            name: templateName,
            language: { code: templateLang || env.whatsapp.defaultTemplateLang || "en" },
            ...(templateParams.length > 0 && {
              components: [
                {
                  type: "body",
                  parameters: templateParams.map((p) => ({ type: "text", text: String(p) })),
                },
              ],
            }),
          },
        }
      : {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: recipient,
          type: "text",
          text: { preview_url: false, body: message },
        };

    const payload = JSON.stringify(bodyObj);

    const options = {
      hostname: "graph.facebook.com",
      path: `/v20.0/${env.whatsapp.phoneNumberId}/messages`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.whatsapp.accessToken}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
    };

    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const data = JSON.parse(body);
            const msgId = data?.messages?.[0]?.id;
            if (!msgId) {
              return resolve({
                failed: true,
                error: "WhatsApp API did not return a confirmed message ID",
              });
            }
            resolve({ success: true, messageId: msgId, data });
          } catch {
            resolve({ failed: true, error: "Invalid JSON response from WhatsApp API" });
          }
        } else {
          resolve({ failed: true, status: res.statusCode, error: body || `HTTP ${res.statusCode}` });
        }
      });
    });

    req.on("error", (err) => resolve({ failed: true, error: err.message }));
    req.write(payload);
    req.end();
  });
}

/**
 * Send SMS message via Twilio REST API (only if configured, never in tests).
 */
function sendSmsApi({ to, message }) {
  return new Promise((resolve) => {
    if (env.isTest || env.externalNotificationsDisabled) {
      return resolve({ skipped: true, reason: "External SMS delivery disabled in test mode" });
    }
    if (!env.sms.enabled) {
      return resolve({ skipped: true, reason: "SMS provider not configured" });
    }

    const recipient = normalizePhone(to);
    if (!recipient) {
      return resolve({ skipped: true, reason: "Invalid recipient phone number" });
    }

    const data = new URLSearchParams({
      To: recipient.startsWith("+") ? recipient : `+${recipient}`,
      From: env.sms.fromNumber,
      Body: message,
    }).toString();

    const auth = Buffer.from(`${env.sms.accountSid}:${env.sms.authToken}`).toString("base64");
    const options = {
      hostname: "api.twilio.com",
      path: `/2010-04-01/Accounts/${env.sms.accountSid}/Messages.json`,
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(data),
      },
    };

    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const parsed = JSON.parse(body);
            resolve({ success: true, messageId: parsed.sid || `sms:${Date.now()}` });
          } catch {
            resolve({ success: true, messageId: `sms:${Date.now()}` });
          }
        } else {
          resolve({ failed: true, status: res.statusCode, error: body });
        }
      });
    });

    req.on("error", (err) => resolve({ failed: true, error: err.message }));
    req.write(data);
    req.end();
  });
}

function buildDeliveryKey({ dedupKey, channel, reviewType, eventId }) {
  const parts = [dedupKey];
  if (reviewType && !String(dedupKey).includes(reviewType)) parts.push(reviewType);
  if (eventId && !String(dedupKey).includes(String(eventId))) parts.push(eventId);
  parts.push(channel);
  return parts.join(":");
}

function nextRetryDate(attempts) {
  const minutes = RETRY_BACKOFF_MINUTES[Math.min(attempts - 1, RETRY_BACKOFF_MINUTES.length - 1)] || 45;
  return new Date(Date.now() + minutes * 60 * 1000);
}

/**
 * Execute delivery for a single channel and return confirmed status metadata.
 */
async function attemptSingleChannel({
  channel,
  recipient,
  title,
  body,
  link,
  emailTemplate,
  emailData,
  whatsappTemplate,
  whatsappParams,
  metadata = {},
  runtimeConfig,
}) {
  if (recipient?.isActive === false) {
    return { status: "SKIPPED", error: "Recipient account is inactive", nonRetryable: true };
  }

  if (channel === "IN_APP") {
    let created = null;
    if (recipient.isStudent || recipient.studentId) {
      created = await notifyStudent({
        studentId: recipient.studentId || recipient.id,
        type: metadata.notificationType || "GENERAL",
        title,
        body,
        link,
      });
    } else if (recipient.userId || recipient.id) {
      created = await notifyUser({
        userId: recipient.userId || recipient.id,
        type: metadata.notificationType || "GENERAL",
        title,
        body,
        link,
      });
    }
    if (!created) {
      return { status: "FAILED", error: "Failed to persist in-app notification" };
    }
    return { status: "SENT", providerMessageId: created.id };
  }

  if (channel === "EMAIL") {
    if (!recipient.email) {
      return { status: "SKIPPED", error: "No recipient email address" };
    }
    if (runtimeConfig && !runtimeConfig.emailEnabled && !env.isTest) {
      return { status: "SKIPPED", error: "Email notifications disabled in settings or env" };
    }
    const ctaUrl = link ? (link.startsWith("http") ? link : `${env.appBaseUrl}${link}`) : env.appBaseUrl;
    const res = emailTemplate
      ? await sendTemplate(emailTemplate, recipient.email, {
          name: recipient.name || "User",
          ...(emailData || {}),
          link: ctaUrl,
        })
      : await sendMail({
          to: recipient.email,
          subject: title,
          heading: title,
          body,
          ctaLabel: "View in SAPMS",
          ctaUrl,
          isHtmlBody: false,
        });

    if (res?.success && res?.messageId) {
      return { status: "SENT", providerMessageId: res.messageId };
    }
    if (res?.skipped) {
      return { status: "SKIPPED", error: res.reason || "Email provider disabled or skipped" };
    }
    return { status: "FAILED", error: res?.error || "Email delivery failed" };
  }

  if (channel === "WHATSAPP") {
    const manualShareUrl = getManualWhatsAppShareUrl({
      phone: recipient.mobile,
      message: `${title}\n\n${body}${link ? `\n\nOpen SAPMS: ${link.startsWith("http") ? link : `${env.appBaseUrl}${link}`}` : ""}`,
    });

    if (!recipient.mobile) {
      return { status: "SKIPPED", error: "No recipient mobile number", extraMetadata: { manualShareUrl } };
    }

    const res = await sendWhatsAppApi({
      to: recipient.mobile,
      message: `*${title}*\n\n${body}${link ? `\n\nLink: ${link.startsWith("http") ? link : `${env.appBaseUrl}${link}`}` : ""}`,
      templateName: whatsappTemplate,
      templateParams: whatsappParams,
      whatsappConsent: Boolean(recipient.whatsappConsent),
      runtimeConfig,
    });

    if (res.success && res.messageId) {
      return { status: "SENT", providerMessageId: res.messageId, extraMetadata: { manualShareUrl } };
    }
    if (res.skipped) {
      return { status: "SKIPPED", error: res.reason, extraMetadata: { manualShareUrl } };
    }
    return { status: "FAILED", error: res.error || "WhatsApp API failed", extraMetadata: { manualShareUrl } };
  }

  if (channel === "SMS") {
    if (!recipient.mobile) {
      return { status: "SKIPPED", error: "No recipient mobile number" };
    }
    const res = await sendSmsApi({ to: recipient.mobile, message: `${title}: ${body}` });
    if (res.success && res.messageId) {
      return { status: "SENT", providerMessageId: res.messageId };
    }
    if (res.skipped) {
      return { status: "SKIPPED", error: res.reason };
    }
    return { status: "FAILED", error: res.error || "SMS API failed" };
  }

  return { status: "SKIPPED", error: `Unsupported channel: ${channel}` };
}

/**
 * Recover stale QUEUED delivery records left behind by crashed or timed-out workers.
 */
async function recoverStaleQueuedDeliveries({ staleMinutes = STALE_QUEUED_MINUTES, limit = 100 } = {}) {
  const cutoff = new Date(Date.now() - staleMinutes * 60 * 1000);
  const staleRows = await prisma.notificationDelivery.findMany({
    where: {
      status: "QUEUED",
      updatedAt: { lte: cutoff },
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });

  let recovered = 0;
  let exhausted = 0;

  for (const row of staleRows) {
    const nextAttempts = (row.attempts || 0) + 1;
    const maxRetries = row.maxRetries || 3;
    const limitReached = nextAttempts >= maxRetries;

    const claimed = await prisma.notificationDelivery.updateMany({
      where: {
        id: row.id,
        status: "QUEUED",
        updatedAt: { lte: cutoff },
      },
      data: {
        status: "FAILED",
        attempts: nextAttempts,
        lastAttemptAt: new Date(),
        error: limitReached
          ? "Recovered from stale QUEUED state (max retries reached)"
          : "Recovered from stale QUEUED state",
        nextRetryAt: limitReached ? null : nextRetryDate(nextAttempts),
      },
    });

    if (claimed.count > 0) {
      recovered += 1;
      if (limitReached) exhausted += 1;
    }
  }

  return { scanned: staleRows.length, recovered, exhausted };
}

/**
 * Atomically claim a notification delivery slot by unique dedupKey.
 * Only one concurrent worker can win `create` or transition a non-SENT/non-cancelled row to `QUEUED`.
 */
async function claimDeliverySlot({ channelDedupKey, createData, updateData, staleMinutes = STALE_QUEUED_MINUTES }) {
  try {
    const created = await prisma.notificationDelivery.create({
      data: {
        ...createData,
        status: "QUEUED",
      },
    });
    return { claimed: true, record: created };
  } catch (err) {
    const isUniqueConflict =
      err?.code === "P2002" ||
      /unique constraint/i.test(err?.message || "");
    if (!isUniqueConflict) throw err;
  }

  // If an old worker crashed while holding QUEUED, recover it before attempting claim.
  const staleCutoff = new Date(Date.now() - staleMinutes * 60 * 1000);
  await prisma.notificationDelivery.updateMany({
    where: {
      dedupKey: channelDedupKey,
      status: "QUEUED",
      updatedAt: { lte: staleCutoff },
    },
    data: {
      status: "FAILED",
      error: "Recovered from stale QUEUED state",
      nextRetryAt: new Date(),
    },
  });

  const existing = await prisma.notificationDelivery.findUnique({
    where: { dedupKey: channelDedupKey },
  });
  if (!existing) {
    return { claimed: false, reason: "Delivery record unavailable" };
  }
  if (existing.status === "SENT") {
    return { claimed: false, reason: "Already delivered (dedup)" };
  }
  if (existing.status === "QUEUED") {
    return { claimed: false, reason: "Already claimed/in-progress by another worker (dedup)" };
  }
  if (existing.status === "SKIPPED" && isCancelledError(existing.error)) {
    return { claimed: false, reason: existing.error || "Cancelled reminder cannot be dispatched" };
  }

  const claimed = await prisma.notificationDelivery.updateMany({
    where: {
      dedupKey: channelDedupKey,
      status: { in: ["FAILED", "PENDING", "SKIPPED"] },
      OR: [{ error: null }, { NOT: { error: { startsWith: CANCELLED_PREFIX } } }],
    },
    data: {
      status: "QUEUED",
      ...updateData,
    },
  });

  if (claimed.count === 0) {
    return { claimed: false, reason: "Concurrent dispatch already claimed this delivery" };
  }

  const refreshed = await prisma.notificationDelivery.findUnique({
    where: { dedupKey: channelDedupKey },
  });
  return { claimed: true, record: refreshed || existing };
}

/**
 * Verify whether a reminder's underlying event has since been cancelled or rescheduled.
 */
async function checkReminderStillValid(delivery) {
  if (!delivery?.eventId) return { valid: true };

  if (delivery.notificationType === "MEETING_REMINDER") {
    const meeting = await prisma.meeting.findUnique({
      where: { id: String(delivery.eventId) },
      select: { id: true, status: true, scheduledAt: true },
    });
    if (!meeting || meeting.status === "CANCELLED") {
      return { valid: false, reason: formatCancelledError("Meeting cancelled") };
    }
    const ts = meeting.scheduledAt ? new Date(meeting.scheduledAt).getTime() : null;
    if (ts && !String(delivery.dedupKey || "").includes(String(ts))) {
      return { valid: false, reason: formatCancelledError("Meeting rescheduled") };
    }
  }

  if (delivery.notificationType === "PRESENTATION_REMINDER") {
    const pres = await prisma.presentation.findUnique({
      where: { id: String(delivery.eventId) },
      select: { id: true, scheduledAt: true },
    });
    if (!pres) {
      return { valid: false, reason: formatCancelledError("Presentation cancelled") };
    }
    const ts = pres.scheduledAt ? new Date(pres.scheduledAt).getTime() : null;
    if (ts && !String(delivery.dedupKey || "").includes(String(ts))) {
      return { valid: false, reason: formatCancelledError("Presentation rescheduled") };
    }
  }

  return { valid: true };
}

/**
 * Dispatch notification through multiple channels with atomic DB claim deduplication,
 * QUEUED lifecycle, delivery confirmation, and bounded retry metadata.
 */
async function dispatchMultiChannel({
  dedupKey,
  channels = ["IN_APP"],
  recipient,
  title,
  body,
  link,
  emailTemplate,
  emailData,
  whatsappTemplate,
  whatsappParams,
  metadata = {},
}) {
  const results = {};
  const runtimeConfig = await getNotificationRuntimeConfig();
  const reviewType = metadata.reviewType || null;
  const eventId = metadata.eventId || metadata.meetingId || metadata.presentationId || metadata.milestoneId || null;
  const projectId = metadata.projectId || null;
  const notificationType = metadata.notificationType || "GENERAL";
  const recipientId = recipient.studentId || recipient.userId || recipient.id || null;
  const recipientRole = recipient.isStudent || recipient.studentId ? "STUDENT" : (recipient.role || "USER");

  for (const channel of channels) {
    const channelDedupKey = buildDeliveryKey({ dedupKey, channel, reviewType, eventId });

    const recipientContact =
      channel === "EMAIL"
        ? recipient.email || recipient.name || recipientId || "unknown"
        : channel === "WHATSAPP" || channel === "SMS"
          ? recipient.mobile || recipient.name || recipientId || "unknown"
          : recipient.email || recipientId || "unknown";

    const persistedMetadata = {
      ...metadata,
      ...(emailTemplate && { emailTemplate }),
      ...(emailData && { emailData }),
      ...(whatsappTemplate && { whatsappTemplate }),
      ...(whatsappParams && { whatsappParams }),
      whatsappConsent: Boolean(recipient.whatsappConsent),
    };

    try {
      // 1. Atomically claim slot in QUEUED state before attempting external provider
      const claim = await claimDeliverySlot({
        channelDedupKey,
        createData: {
          dedupKey: channelDedupKey,
          channel,
          recipient: recipientContact,
          recipientId,
          recipientName: recipient.name || null,
          recipientRole,
          notificationType,
          eventId: eventId ? String(eventId) : null,
          projectId,
          reviewType,
          title,
          body,
          link: link || null,
          attempts: 0,
          maxRetries: 3,
          metadata: persistedMetadata,
        },
        updateData: {
          title,
          body,
          link: link || null,
          metadata: persistedMetadata,
        },
      });

      if (!claim.claimed) {
        results[channel] = { skipped: true, reason: claim.reason };
        continue;
      }
      const queuedRecord = claim.record;

      // 2. Execute delivery
      const outcome = await attemptSingleChannel({
        channel,
        recipient,
        title,
        body,
        link,
        emailTemplate,
        emailData,
        whatsappTemplate,
        whatsappParams,
        metadata,
        runtimeConfig,
      });

      const nextAttempts = (queuedRecord?.attempts || 0) + (outcome.status === "SKIPPED" ? 0 : 1);
      const shouldScheduleRetry =
        outcome.status === "FAILED" && nextAttempts < (queuedRecord?.maxRetries || 3);

      await prisma.notificationDelivery.update({
        where: { dedupKey: channelDedupKey },
        data: {
          status: outcome.status,
          error: outcome.error || null,
          attempts: nextAttempts,
          lastAttemptAt: new Date(),
          nextRetryAt: shouldScheduleRetry ? nextRetryDate(nextAttempts) : null,
          providerMessageId: outcome.providerMessageId || null,
          metadata: { ...persistedMetadata, ...(outcome.extraMetadata || {}) },
          sentAt: outcome.status === "SENT" ? new Date() : null,
        },
      });

      results[channel] = {
        status: outcome.status,
        error: outcome.error || null,
        providerMessageId: outcome.providerMessageId || null,
      };
    } catch (err) {
      console.error(`Multi-channel dispatch error on ${channel}:`, err.message);
      results[channel] = { status: "FAILED", error: err.message };

      await prisma.notificationDelivery
        .updateMany({
          where: { dedupKey: channelDedupKey },
          data: {
            status: "FAILED",
            error: err.message,
            lastAttemptAt: new Date(),
            nextRetryAt: nextRetryDate(1),
          },
        })
        .catch(() => {});
    }
  }

  return results;
}

/**
 * Retry a failed or skipped delivery record (bounded by maxRetries, backoff,
 * cancelled-reminder checks, current consent, and active account status).
 */
async function retryDelivery(deliveryId, { force = false, actorUserId = null } = {}) {
  const delivery = await prisma.notificationDelivery.findUnique({ where: { id: deliveryId } });
  if (!delivery) {
    return { notFound: true, message: "Delivery record not found." };
  }

  if (delivery.status === "SENT" && !force) {
    return { skipped: true, reason: "Message already delivered (duplicate prevented)", delivery };
  }

  if (delivery.status === "QUEUED" && !force) {
    return { skipped: true, reason: "Delivery currently in progress", delivery };
  }

  if (isCancelledError(delivery.error) || (delivery.status === "SKIPPED" && /cancel|reschedul/i.test(delivery.error || ""))) {
    return {
      cancelled: true,
      skipped: true,
      reason: delivery.error || "Cancelled or outdated reminder cannot be resent",
      delivery,
    };
  }

  const reminderValidity = await checkReminderStillValid(delivery);
  if (!reminderValidity.valid) {
    const cancelled = await prisma.notificationDelivery.update({
      where: { id: delivery.id },
      data: {
        status: "SKIPPED",
        error: reminderValidity.reason,
        nextRetryAt: null,
      },
    });
    return {
      cancelled: true,
      skipped: true,
      reason: reminderValidity.reason,
      delivery: cancelled,
    };
  }

  if (!force && (delivery.attempts || 0) >= (delivery.maxRetries || 3)) {
    return {
      limitReached: true,
      message: `Maximum retry limit (${delivery.maxRetries || 3}) reached.`,
      delivery,
    };
  }

  if (!force && delivery.nextRetryAt && new Date(delivery.nextRetryAt) > new Date()) {
    return {
      backoffActive: true,
      skipped: true,
      reason: `Retry backoff active until ${new Date(delivery.nextRetryAt).toISOString()}`,
      delivery,
    };
  }

  const claim = await prisma.notificationDelivery.updateMany({
    where: force
      ? { id: delivery.id }
      : { id: delivery.id, status: { in: ["FAILED", "PENDING", "SKIPPED"] } },
    data: { status: "QUEUED" },
  });
  if (claim.count === 0) {
    return { skipped: true, reason: "Delivery already claimed by another worker", delivery };
  }

  const runtimeConfig = await getNotificationRuntimeConfig();
  const meta = delivery.metadata && typeof delivery.metadata === "object" ? delivery.metadata : {};

  // Resolve fresh recipient info + active account state + live consent
  let recipient = {
    id: delivery.recipientId,
    name: delivery.recipientName || "User",
    email: delivery.channel === "EMAIL" ? delivery.recipient : undefined,
    mobile: delivery.channel === "WHATSAPP" || delivery.channel === "SMS" ? delivery.recipient : undefined,
    isStudent: delivery.recipientRole === "STUDENT",
    role: delivery.recipientRole,
    whatsappConsent: Boolean(meta.whatsappConsent),
    isActive: true,
  };

  if (delivery.recipientId) {
    if (delivery.recipientRole === "STUDENT") {
      const student = await prisma.student.findUnique({
        where: { id: delivery.recipientId },
        select: { id: true, name: true, email: true, mobile: true, whatsappConsent: true, isActive: true },
      });
      if (!student || !student.isActive) {
        const skipped = await prisma.notificationDelivery.update({
          where: { id: delivery.id },
          data: {
            status: "SKIPPED",
            error: "Recipient student account is inactive or no longer exists",
            nextRetryAt: null,
          },
        });
        return { skipped: true, inactiveRecipient: true, reason: skipped.error, delivery: skipped };
      }
      recipient = { ...student, studentId: student.id, isStudent: true, role: "STUDENT" };
    } else {
      const user = await prisma.user.findUnique({
        where: { id: delivery.recipientId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          whatsappConsent: true,
          faculty: { select: { mobile: true } },
          mentor: { select: { mobile: true } },
        },
      });
      if (!user || !user.isActive) {
        const skipped = await prisma.notificationDelivery.update({
          where: { id: delivery.id },
          data: {
            status: "SKIPPED",
            error: "Recipient user account is inactive or no longer exists",
            nextRetryAt: null,
          },
        });
        return { skipped: true, inactiveRecipient: true, reason: skipped.error, delivery: skipped };
      }
      recipient = {
        id: user.id,
        userId: user.id,
        name: user.name,
        email: user.email,
        mobile: user.faculty?.mobile || user.mentor?.mobile || undefined,
        role: user.role,
        isActive: user.isActive,
        whatsappConsent: Boolean(user.whatsappConsent),
      };
    }
  }

  const outcome = await attemptSingleChannel({
    channel: delivery.channel,
    recipient,
    title: delivery.title || "SAPMS Notification",
    body: delivery.body || "",
    link: delivery.link || undefined,
    emailTemplate: meta.emailTemplate,
    emailData: meta.emailData,
    whatsappTemplate: meta.whatsappTemplate,
    whatsappParams: meta.whatsappParams,
    metadata: meta,
    runtimeConfig,
  });

  const nextAttempts =
    outcome.status === "SKIPPED" ? (delivery.attempts || 0) : (delivery.attempts || 0) + 1;
  const shouldScheduleRetry = outcome.status === "FAILED" && nextAttempts < (delivery.maxRetries || 3);

  const updated = await prisma.notificationDelivery.update({
    where: { id: delivery.id },
    data: {
      status: outcome.status,
      error: outcome.error || null,
      attempts: nextAttempts,
      lastAttemptAt: new Date(),
      nextRetryAt: shouldScheduleRetry ? nextRetryDate(nextAttempts) : null,
      providerMessageId: outcome.providerMessageId || delivery.providerMessageId,
      sentAt: outcome.status === "SENT" ? new Date() : delivery.sentAt,
      metadata: {
        ...meta,
        whatsappConsent: Boolean(recipient.whatsappConsent),
        ...(outcome.extraMetadata || {}),
        ...(actorUserId && { lastRetriedBy: actorUserId, lastRetriedAt: new Date().toISOString() }),
      },
    },
  });

  return { delivery: updated, outcome };
}

/**
 * Recover stale QUEUED deliveries and process due FAILED retries in bounded batches.
 */
async function processFailedRetries({ limit = 25, staleMinutes = STALE_QUEUED_MINUTES } = {}) {
  const recovery = await recoverStaleQueuedDeliveries({ staleMinutes }).catch(() => ({
    scanned: 0,
    recovered: 0,
    exhausted: 0,
  }));

  const now = new Date();
  const candidates = await prisma.notificationDelivery.findMany({
    where: {
      status: "FAILED",
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  });

  const eligible = candidates.filter((d) => (d.attempts || 0) < (d.maxRetries || 3));
  let retried = 0;
  let succeeded = 0;

  for (const item of eligible) {
    const res = await retryDelivery(item.id);
    if (!res.skipped && !res.limitReached) {
      retried += 1;
      if (res.delivery?.status === "SENT") succeeded += 1;
    }
  }

  return {
    recoveredStale: recovery.recovered,
    scanned: eligible.length,
    retried,
    succeeded,
  };
}

/**
 * Cancel pending/queued/failed reminders when a meeting or presentation is rescheduled or cancelled.
 */
async function cancelOutdatedReminders({ eventId, reason = "Cancelled or rescheduled" }) {
  if (!eventId) return { count: 0 };
  return prisma.notificationDelivery.updateMany({
    where: {
      eventId: String(eventId),
      status: { in: ["QUEUED", "PENDING", "FAILED"] },
    },
    data: {
      status: "SKIPPED",
      error: formatCancelledError(reason),
      nextRetryAt: null,
    },
  });
}

module.exports = {
  dispatchMultiChannel,
  retryDelivery,
  processFailedRetries,
  recoverStaleQueuedDeliveries,
  cancelOutdatedReminders,
  getManualWhatsAppShareUrl,
  getNotificationRuntimeConfig,
  sendWhatsAppApi,
  sendSmsApi,
  normalizePhone,
  buildDeliveryKey,
  STALE_QUEUED_MINUTES,
};
