-- planner: how many times the student changed the plan
ALTER TABLE "UserStudyPlan" ADD COLUMN "editCount" INTEGER NOT NULL DEFAULT 0;

-- interview notes get their own category (shown in the Interview tab, not in the Notes library)
UPDATE "Subject" SET "category" = 'interview' WHERE "code" IN ('INTERVIEWEN', 'INTERVIEWHI');
