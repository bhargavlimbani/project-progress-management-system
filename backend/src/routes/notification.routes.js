const express = require("express");
const { authenticate, authorize } = require("../middleware/auth.middleware");
const {
  getNotifications,
  markAsRead,
  getUnreadCount,
  getDeliveryLogs,
  retryDeliveryLog,
  retryAllFailed,
  runRemindersNow,
  sendAnnouncement,
} = require("../controllers/notification.controller");

const router = express.Router();
router.use(authenticate);

// User / Student personal notifications
router.get("/", getNotifications);
router.get("/unread-count", getUnreadCount);
router.post("/mark-read", markAsRead);

// Announcements (Admin / scoped Faculty)
router.post("/announcements", authorize("ADMIN", "FACULTY"), sendAnnouncement);

// Admin Notification Delivery Management Dashboard
router.get("/deliveries", authorize("ADMIN"), getDeliveryLogs);
router.post("/deliveries/retry-failed", authorize("ADMIN"), retryAllFailed);
router.post("/deliveries/:id/retry", authorize("ADMIN"), retryDeliveryLog);
router.post("/reminders/run", authorize("ADMIN"), runRemindersNow);

module.exports = router;
