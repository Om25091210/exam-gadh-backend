-- CreateTable
CREATE TABLE "Banner" (
    "id" UUID NOT NULL,
    "titleEn" TEXT NOT NULL,
    "titleHi" TEXT NOT NULL,
    "imageKey" TEXT NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'none',
    "linkUrl" TEXT,
    "examId" TEXT,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "status" "ContentStatus" NOT NULL DEFAULT 'draft',
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Banner_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Banner_status_startsAt_endsAt_idx" ON "Banner"("status", "startsAt", "endsAt");

-- A banner must end after it starts, and a link banner needs an https address
ALTER TABLE "Banner" ADD CONSTRAINT "Banner_window_check" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "endsAt" > "startsAt");
ALTER TABLE "Banner" ADD CONSTRAINT "Banner_link_check" CHECK ("action" <> 'link' OR "linkUrl" LIKE 'https://%');
