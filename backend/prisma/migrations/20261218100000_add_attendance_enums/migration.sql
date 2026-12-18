-- Non-destructive addition of Attendance enums and NotificationType value
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'ABSENT', 'LEAVE', 'NOT_MARKED');
CREATE TYPE "AttendanceType" AS ENUM ('DAILY', 'REVIEW_1', 'REVIEW_2', 'FINAL_REVIEW', 'MENTOR_MEETING', 'FACULTY_MEETING');
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ATTENDANCE_ALERT';
