-- AlterTable
ALTER TABLE "Meeting" ADD COLUMN     "reminder1hSentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "NotificationDelivery" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "eventId" TEXT,
ADD COLUMN     "lastAttemptAt" TIMESTAMP(3),
ADD COLUMN     "link" TEXT,
ADD COLUMN     "maxRetries" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "nextRetryAt" TIMESTAMP(3),
ADD COLUMN     "notificationType" TEXT,
ADD COLUMN     "projectId" TEXT,
ADD COLUMN     "providerMessageId" TEXT,
ADD COLUMN     "recipientId" TEXT,
ADD COLUMN     "recipientName" TEXT,
ADD COLUMN     "recipientRole" TEXT,
ADD COLUMN     "reviewType" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "status" SET DEFAULT 'QUEUED';

-- AlterTable
ALTER TABLE "Presentation" ADD COLUMN     "reminder1hSentAt" TIMESTAMP(3),
ADD COLUMN     "reminder24hSentAt" TIMESTAMP(3),
ADD COLUMN     "timeZone" TEXT NOT NULL DEFAULT 'Asia/Kolkata';

-- AlterTable
ALTER TABLE "Student" ADD COLUMN     "whatsappConsent" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "whatsappConsent" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "NotificationDelivery_status_createdAt_idx" ON "NotificationDelivery"("status", "createdAt");

-- CreateIndex
CREATE INDEX "NotificationDelivery_channel_status_idx" ON "NotificationDelivery"("channel", "status");

-- CreateIndex
CREATE INDEX "NotificationDelivery_projectId_idx" ON "NotificationDelivery"("projectId");

-- CreateIndex
CREATE INDEX "NotificationDelivery_notificationType_idx" ON "NotificationDelivery"("notificationType");
