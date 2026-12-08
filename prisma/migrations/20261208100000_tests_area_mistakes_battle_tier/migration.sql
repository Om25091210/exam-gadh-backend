-- Test-tab taxonomy (subject-wise areas), adaptive battle tiers, and the mistake notebook.
ALTER TABLE "Subject" ADD COLUMN "area" TEXT;
ALTER TABLE "Topic" ADD COLUMN "area" TEXT;
ALTER TABLE "Test" ADD COLUMN "area" TEXT;
ALTER TABLE "Test" ADD COLUMN "sort" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Battle" ADD COLUMN "tier" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BattleRating" ADD COLUMN "tier" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BattleRating" ADD COLUMN "tierStats" JSONB NOT NULL DEFAULT '[]';
CREATE INDEX "Test_area_kind_sort_idx" ON "Test"("area", "kind", "sort");

CREATE TABLE "UserMistake" (
    "userId" UUID NOT NULL,
    "questionId" UUID NOT NULL,
    "topicCode" TEXT,
    "lastSource" TEXT NOT NULL DEFAULT 'test',
    "wrongCount" INTEGER NOT NULL DEFAULT 1,
    "firstWrongAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastWrongAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "masteredAt" TIMESTAMP(3),
    "visibleAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserMistake_pkey" PRIMARY KEY ("userId","questionId")
);
CREATE INDEX "UserMistake_userId_masteredAt_lastWrongAt_idx" ON "UserMistake"("userId", "masteredAt", "lastWrongAt");
ALTER TABLE "UserMistake" ADD CONSTRAINT "UserMistake_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill from tests already taken: a wrong answer is a mistake; a later correct answer makes it mastered.
INSERT INTO "UserMistake" ("userId", "questionId", "topicCode", "lastSource", "wrongCount", "firstWrongAt", "lastWrongAt", "masteredAt", "visibleAt")
SELECT x."userId", x."questionId", x."topicCode", 'test', x.wrongs, x.first_wrong, x.last_wrong,
       CASE WHEN x.last_right IS NOT NULL AND x.last_right > x.last_wrong THEN x.last_right END,
       COALESCE(x.visible, x.first_wrong)
FROM (
  SELECT at."userId", t."questionId", max(t.snapshot->>'topicCode') AS "topicCode",
         count(*) FILTER (WHERE a.selected <> (t.snapshot->>'answer')::int) AS wrongs,
         min(at."submittedAt") FILTER (WHERE a.selected <> (t.snapshot->>'answer')::int) AS first_wrong,
         max(at."submittedAt") FILTER (WHERE a.selected <> (t.snapshot->>'answer')::int) AS last_wrong,
         max(at."submittedAt") FILTER (WHERE a.selected = (t.snapshot->>'answer')::int) AS last_right,
         max(v."resultReleaseAt") AS visible
  FROM "AttemptAnswer" a
  JOIN "Attempt" at ON at.id = a."attemptId" AND at.status <> 'in_progress' AND at."submittedAt" IS NOT NULL
  JOIN "TestVersion" v ON v.id = at."testVersionId"
  JOIN "TestVersionQuestion" t ON t.id = a."tvqId" AND t.snapshot IS NOT NULL
  WHERE a.selected IS NOT NULL
  GROUP BY at."userId", t."questionId"
) x
WHERE x.wrongs > 0
ON CONFLICT DO NOTHING;

-- ... and from battles (answers are [{ i, option, correct }], questions are Battle.questionIds[i + 1])
INSERT INTO "UserMistake" ("userId", "questionId", "topicCode", "lastSource", "wrongCount", "firstWrongAt", "lastWrongAt", "visibleAt")
SELECT p."userId", b."questionIds"[(e.value->>'i')::int + 1]::uuid, max(q."topicCode"), 'battle', count(*), min(b."finishedAt"), max(b."finishedAt"), min(b."finishedAt")
FROM "BattlePlayer" p
JOIN "Battle" b ON b.id = p."battleId" AND b.status = 'finished' AND b."finishedAt" IS NOT NULL
CROSS JOIN LATERAL jsonb_array_elements(p.answers) e(value)
JOIN "Question" q ON q.id = b."questionIds"[(e.value->>'i')::int + 1]::uuid
WHERE p."userId" IS NOT NULL AND (e.value->>'correct')::boolean = false AND e.value->>'option' IS NOT NULL
GROUP BY p."userId", b."questionIds"[(e.value->>'i')::int + 1]
ON CONFLICT DO NOTHING;
