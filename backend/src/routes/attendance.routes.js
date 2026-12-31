const express = require("express");
const { authenticate, authorize } = require("../middleware/auth.middleware");
const {
  getAttendance,
  getDailySheet,
  recordAttendance,
  getAttendanceSummary,
  getSubjectStudents,
  getProjectEvents,
  getProjectAttendanceSheet,
  recordProjectAttendance,
  getAttendanceHistory,
  getAttendanceAuditLogs,
  getMyAttendance,
  getAttendanceReport,
  exportAttendanceReport,
  getReportStudents,
  getManualAttendanceWhatsAppLink,
} = require("../controllers/attendance.controller");

const router = express.Router();
router.use(authenticate);

// Student read-only personal attendance dashboard
router.get("/my", authorize("STUDENT"), getMyAttendance);

// Reports & exports (role-scoped inside controller & service)
router.get("/reports/export", exportAttendanceReport);
router.get("/reports", getAttendanceReport);
router.get("/report-students", authorize("ADMIN", "FACULTY", "MENTOR"), getReportStudents);

// History & audit trails (role-scoped)
router.get("/history", getAttendanceHistory);
router.get("/audit-logs", authorize("ADMIN", "FACULTY", "MENTOR"), getAttendanceAuditLogs);

// Daily attendance endpoints (Admin & Assigned Faculty)
router.get("/daily", authorize("ADMIN", "FACULTY"), getDailySheet);
router.post("/daily", authorize("ADMIN", "FACULTY"), recordAttendance);
router.get("/summary/:subjectId", authorize("ADMIN", "FACULTY"), getAttendanceSummary);
router.get("/students/:subjectId", authorize("ADMIN", "FACULTY"), getSubjectStudents);

// Project Review & Meeting attendance endpoints
router.get("/project-events", authorize("ADMIN", "FACULTY", "MENTOR"), getProjectEvents);
router.get("/project-sheet", authorize("ADMIN", "FACULTY", "MENTOR"), getProjectAttendanceSheet);
router.post("/project", authorize("ADMIN", "FACULTY", "MENTOR"), recordProjectAttendance);

// Free manual WhatsApp share helper for staff
router.get("/whatsapp-link", authorize("ADMIN", "FACULTY", "MENTOR"), getManualAttendanceWhatsAppLink);

// Legacy / general endpoints preserved (strictly role-scoped inside controller)
router.get("/", getAttendance);
router.post("/", authorize("ADMIN", "FACULTY"), recordAttendance);

module.exports = router;
