-- CreateEnum
CREATE TYPE "EvaluationReviewType" AS ENUM ('REVIEW_1', 'REVIEW_2', 'FINAL_REVIEW');

-- DropIndex
DROP INDEX "Evaluation_projectId_key";

-- DropIndex
DROP INDEX "EvaluationCriteria_subjectId_name_key";

-- AlterTable
ALTER TABLE "Evaluation" ADD COLUMN     "reviewType" "EvaluationReviewType" NOT NULL DEFAULT 'FINAL_REVIEW',
ADD COLUMN     "title" TEXT;

-- AlterTable
ALTER TABLE "EvaluationCriteria" ADD COLUMN     "reviewType" "EvaluationReviewType" NOT NULL DEFAULT 'FINAL_REVIEW';

-- CreateIndex
CREATE INDEX "Evaluation_projectId_idx" ON "Evaluation"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "Evaluation_projectId_reviewType_key" ON "Evaluation"("projectId", "reviewType");

-- CreateIndex
CREATE INDEX "EvaluationCriteria_subjectId_reviewType_idx" ON "EvaluationCriteria"("subjectId", "reviewType");

-- CreateIndex
CREATE UNIQUE INDEX "EvaluationCriteria_subjectId_reviewType_name_key" ON "EvaluationCriteria"("subjectId", "reviewType", "name");
