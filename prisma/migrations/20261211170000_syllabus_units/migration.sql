-- CreateTable
CREATE TABLE "SyllabusUnit" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "paperCode" TEXT NOT NULL,
    "paperNo" INTEGER NOT NULL,
    "paperEn" TEXT NOT NULL,
    "paperHi" TEXT NOT NULL,
    "paperNoteEn" TEXT NOT NULL DEFAULT '',
    "paperNoteHi" TEXT NOT NULL DEFAULT '',
    "marks" INTEGER NOT NULL DEFAULT 0,
    "minutes" INTEGER NOT NULL DEFAULT 0,
    "partNo" INTEGER NOT NULL,
    "partEn" TEXT NOT NULL,
    "partHi" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameHi" TEXT NOT NULL,
    "detailEn" TEXT NOT NULL DEFAULT '',
    "detailHi" TEXT NOT NULL DEFAULT '',
    "studyMin" INTEGER NOT NULL DEFAULT 90,
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SyllabusUnit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyllabusUnit_examId_stage_sort_idx" ON "SyllabusUnit"("examId", "stage", "sort");

-- CreateIndex
CREATE UNIQUE INDEX "SyllabusUnit_examId_code_key" ON "SyllabusUnit"("examId", "code");

