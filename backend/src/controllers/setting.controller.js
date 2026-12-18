const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const { logActivity } = require("../services/activityLog.service");

// Default system configurations
const DEFAULT_SETTINGS = {
  ATTENDANCE_ENABLED: "false",
  DAILY_ATTENDANCE_ENABLED: "false",
  PROJECT_ATTENDANCE_ENABLED: "false",
  MIN_ATTENDANCE_FOR_IDEA: "0",
  ATTENDANCE_LEAVE_POLICY: "EXCLUDE",
  ATTENDANCE_NOTIFY_ABSENT: "false",
  ATTENDANCE_NOTIFY_LOW: "false",
  ATTENDANCE_NOTIFY_PROJECT: "false",
  ALLOW_STUDENT_TEAM_CREATION: "true",
  NOTIFY_ON_IDEA_SUBMISSION: "true",
  EMAIL_NOTIFICATIONS_ENABLED: "true",
  WHATSAPP_MODE: "manual",
  WHATSAPP_CLOUD_ENABLED: "false",
  REMINDER_24H_ENABLED: "true",
  REMINDER_1H_ENABLED: "true",
  REMINDER_MEETINGS_ENABLED: "true",
  REMINDER_MILESTONES_ENABLED: "true",
  REMINDER_WEEKLY_ENABLED: "true",
  MILESTONE_REMINDER_HOURS: "48",
};

const getSettings = asyncHandler(async (req, res) => {
  const dbSettings = await prisma.systemSetting.findMany();
  const settingsMap = { ...DEFAULT_SETTINGS };

  for (const s of dbSettings) {
    settingsMap[s.key] = s.value;
  }

  res.json(settingsMap);
});

const updateSettings = asyncHandler(async (req, res) => {
  const updates = req.body; // e.g. { ATTENDANCE_ENABLED: "true", MIN_ATTENDANCE_FOR_IDEA: "75" }

  const results = {};
  for (const [key, value] of Object.entries(updates)) {
    const record = await prisma.systemSetting.upsert({
      where: { key },
      create: { key, value: String(value) },
      update: { value: String(value) },
    });
    results[record.key] = record.value;
  }

  await logActivity({
    userId: req.user.id,
    action: "SYSTEM_SETTINGS_UPDATED",
    entityType: "SystemSetting",
    metadata: updates,
  });

  res.json({ message: "Settings updated successfully.", settings: results });
});

module.exports = {
  getSettings,
  updateSettings,
  DEFAULT_SETTINGS,
};
