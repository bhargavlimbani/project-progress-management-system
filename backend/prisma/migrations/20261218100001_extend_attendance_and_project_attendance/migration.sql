-- Extend AttendanceRecord non-destructively while preserving existing records
ALTER TABLE "AttendanceRecord"
  ADD COLUMN IF NOT EXISTS "status" "AttendanceStatus",
  ADD COLUMN IF NOT EXISTS "attendanceType" "AttendanceType" NOT NULL DEFAULT 'DAILY',
  ADD COLUMN IF NOT EXISTS "recordedById" TEXT,
  ADD COLUMN IF NOT EXISTS "recordedByRole" "Role",
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill existing records so historical attendance maintains exact Present/Absent meaning
UPDATE "AttendanceRecord"
SET "status" = CASE
  WHEN "isPresent" = true THEN 'PRESENT'::"AttendanceStatus"
  ELSE 'ABSENT'::"AttendanceStatus"
END
WHERE "status" IS NULL;

ALTER TABLE "AttendanceRecord"
  ALTER COLUMN "status" SET NOT NULL,
  ALTER COLUMN "status" SET DEFAULT 'NOT_MARKED';

CREATE INDEX IF NOT EXISTS "AttendanceRecord_subjectId_date_idx" ON "AttendanceRecord"("subjectId", "date");
CREATE INDEX IF NOT EXISTS "AttendanceRecord_studentId_date_idx" ON "AttendanceRecord"("studentId", "date");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'AttendanceRecord_recordedById_fkey'
  ) THEN
    ALTER TABLE "AttendanceRecord"
      ADD CONSTRAINT "AttendanceRecord_recordedById_fkey"
      FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Create ProjectAttendance table for Review 1, Review 2, Final Review, and Mentor/Faculty Meetings
CREATE TABLE IF NOT EXISTS "ProjectAttendance" (
  "id" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "subjectId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "attendanceType" "AttendanceType" NOT NULL,
  "scheduledEventId" TEXT NOT NULL,
  "presentationId" TEXT,
  "meetingId" TEXT,
  "status" "AttendanceStatus" NOT NULL DEFAULT 'NOT_MARKED',
  "sessionAt" TIMESTAMP(3) NOT NULL,
  "timeZone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  "remarks" TEXT,
  "recordedById" TEXT,
  "recordedByRole" "Role",
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProjectAttendance_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProjectAttendance_studentId_scheduledEventId_attendanceType_key"
  ON "ProjectAttendance"("studentId", "scheduledEventId", "attendanceType");

CREATE INDEX IF NOT EXISTS "ProjectAttendance_projectId_attendanceType_sessionAt_idx"
  ON "ProjectAttendance"("projectId", "attendanceType", "sessionAt");

CREATE INDEX IF NOT EXISTS "ProjectAttendance_studentId_sessionAt_idx"
  ON "ProjectAttendance"("studentId", "sessionAt");

CREATE INDEX IF NOT EXISTS "ProjectAttendance_subjectId_sessionAt_idx"
  ON "ProjectAttendance"("subjectId", "sessionAt");

CREATE INDEX IF NOT EXISTS "ProjectAttendance_presentationId_idx"
  ON "ProjectAttendance"("presentationId");

CREATE INDEX IF NOT EXISTS "ProjectAttendance_meetingId_idx"
  ON "ProjectAttendance"("meetingId");

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_presentationId_fkey"
  FOREIGN KEY ("presentationId") REFERENCES "Presentation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_meetingId_fkey"
  FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ProjectAttendance"
  ADD CONSTRAINT "ProjectAttendance_recordedById_fkey"
  FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
