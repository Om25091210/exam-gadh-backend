-- CreateTable
CREATE TABLE "UserStudyPlan" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "examDate" TEXT,
    "hoursPerDay" DOUBLE PRECISION NOT NULL,
    "studyDays" INTEGER[],
    "wakeMin" INTEGER NOT NULL,
    "bedMin" INTEGER NOT NULL,
    "workStartMin" INTEGER,
    "workEndMin" INTEGER,
    "window" TEXT NOT NULL DEFAULT 'evening',
    "level" TEXT NOT NULL DEFAULT 'intermediate',
    "remindersOn" BOOLEAN NOT NULL DEFAULT true,
    "wakeAlarmOn" BOOLEAN NOT NULL DEFAULT true,
    "subjectBias" JSONB NOT NULL DEFAULT '{}',
    "startDate" TEXT NOT NULL,
    "endDate" TEXT,
    "warnings" JSONB NOT NULL DEFAULT '[]',
    "stats" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserStudyPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserStudyTask" (
    "id" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "date" TEXT NOT NULL,
    "startMin" INTEGER NOT NULL,
    "minutes" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "topicCode" TEXT,
    "subjectCode" TEXT,
    "refKind" TEXT,
    "refId" TEXT,
    "titleEn" TEXT NOT NULL,
    "titleHi" TEXT NOT NULL,
    "subjectEn" TEXT,
    "subjectHi" TEXT,
    "part" INTEGER,
    "parts" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "doneAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),

    CONSTRAINT "UserStudyTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserStudyPlan_userId_status_idx" ON "UserStudyPlan"("userId", "status");

-- CreateIndex
CREATE INDEX "UserStudyTask_userId_date_status_idx" ON "UserStudyTask"("userId", "date", "status");

-- CreateIndex
CREATE INDEX "UserStudyTask_planId_date_idx" ON "UserStudyTask"("planId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "UserStudyTask_planId_key_key" ON "UserStudyTask"("planId", "key");

-- AddForeignKey
ALTER TABLE "UserStudyPlan" ADD CONSTRAINT "UserStudyPlan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserStudyTask" ADD CONSTRAINT "UserStudyTask_planId_fkey" FOREIGN KEY ("planId") REFERENCES "UserStudyPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserStudyTask" ADD CONSTRAINT "UserStudyTask_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- one active plan per student
CREATE UNIQUE INDEX "UserStudyPlan_one_active" ON "UserStudyPlan"("userId") WHERE "status" = 'active';
