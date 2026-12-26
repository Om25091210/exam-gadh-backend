-- Everything a student sees belongs to an exam. Questions and current affairs gain the column; what exists today is CGPSC.
ALTER TABLE "Question" ADD COLUMN "examId" TEXT;
ALTER TABLE "CurrentAffair" ADD COLUMN "examId" TEXT;
CREATE INDEX "Question_examId_status_idx" ON "Question"("examId", "status");
CREATE INDEX "CurrentAffair_examId_status_date_idx" ON "CurrentAffair"("examId", "status", "date");

UPDATE "Question" SET "examId" = '002' WHERE "examId" IS NULL AND EXISTS (SELECT 1 FROM "Exam" WHERE id = '002');
UPDATE "CurrentAffair" SET "examId" = '002' WHERE "examId" IS NULL AND EXISTS (SELECT 1 FROM "Exam" WHERE id = '002');
UPDATE "Material" SET "examId" = '002' WHERE "examId" IS NULL AND EXISTS (SELECT 1 FROM "Exam" WHERE id = '002');
UPDATE "Subject" SET "examId" = '002' WHERE "examId" IS NULL AND EXISTS (SELECT 1 FROM "Exam" WHERE id = '002') AND EXISTS (SELECT 1 FROM "Note" n WHERE n."subjectCode" = "Subject"."code");
