import { Prisma } from '@prisma/client';

export interface AnswerOutcome {
  questionId: string;
  topicCode: string | null;
  correct: boolean;
}

/**
 * Writes what a student just answered into the mistake notebook, inside the caller's transaction:
 * a wrong answer adds (or re-opens) a mistake, a correct answer marks an open mistake as mastered.
 * Unanswered questions are not mistakes. `visibleAt` is when the answer key may be shown (a test with a delayed result).
 */
export async function logAnswers(tx: Prisma.TransactionClient, userId: string, source: 'test' | 'battle', answers: AnswerOutcome[], at: Date, visibleAt: Date | null = null): Promise<void> {
  const wrong = dedupe(answers.filter((a) => !a.correct));
  const right = dedupe(answers.filter((a) => a.correct)).filter((a) => !wrong.some((w) => w.questionId === a.questionId));
  const atIso = at.toISOString();
  const visIso = (visibleAt ?? at).toISOString();
  if (wrong.length) {
    await tx.$executeRaw`
      INSERT INTO "UserMistake" ("userId", "questionId", "topicCode", "lastSource", "wrongCount", "firstWrongAt", "lastWrongAt", "visibleAt")
      SELECT ${userId}::uuid, x.q, NULLIF(x.t, ''), ${source}, 1, (${atIso}::timestamptz AT TIME ZONE 'UTC'), (${atIso}::timestamptz AT TIME ZONE 'UTC'), (${visIso}::timestamptz AT TIME ZONE 'UTC')
      FROM unnest(${wrong.map((a) => a.questionId)}::uuid[], ${wrong.map((a) => a.topicCode ?? '')}::text[]) AS x(q, t)
      ON CONFLICT ("userId", "questionId") DO UPDATE SET
        "wrongCount" = "UserMistake"."wrongCount" + 1,
        "lastWrongAt" = EXCLUDED."lastWrongAt",
        "lastSource" = EXCLUDED."lastSource",
        "masteredAt" = NULL,
        "visibleAt" = LEAST("UserMistake"."visibleAt", EXCLUDED."visibleAt")`;
  }
  if (right.length) {
    await tx.$executeRaw`
      UPDATE "UserMistake" SET "masteredAt" = (${atIso}::timestamptz AT TIME ZONE 'UTC')
      WHERE "userId" = ${userId}::uuid AND "questionId" = ANY(${right.map((a) => a.questionId)}::uuid[]) AND "masteredAt" IS NULL`;
  }
}

function dedupe(a: AnswerOutcome[]): AnswerOutcome[] {
  return [...new Map(a.map((x) => [x.questionId, x])).values()];
}

/** Profile rating, 0 to 100: how accurately the student answers, how well they score in tests and how many mistakes they have fixed. */
export interface RatingInput {
  correct: number;
  wrong: number;
  testPcts: number[];
  mastered: number;
  pending: number;
}
export const RATING_MIN_QUESTIONS = 10;
export const BANDS = [
  { key: 'beginner', from: 0 },
  { key: 'learner', from: 25 },
  { key: 'skilled', from: 45 },
  { key: 'expert', from: 65 },
  { key: 'master', from: 80 },
] as const;

export function computeRating(i: RatingInput) {
  const answered = i.correct + i.wrong;
  const parts: Array<{ w: number; v: number }> = [];
  if (answered > 0) parts.push({ w: 0.5, v: (i.correct / answered) * 100 });
  if (i.testPcts.length) parts.push({ w: 0.3, v: Math.max(0, i.testPcts.reduce((n, x) => n + x, 0) / i.testPcts.length) });
  if (i.mastered + i.pending > 0) parts.push({ w: 0.2, v: (i.mastered / (i.mastered + i.pending)) * 100 });
  const wsum = parts.reduce((n, p) => n + p.w, 0);
  const score = wsum ? Math.round(parts.reduce((n, p) => n + p.w * p.v, 0) / wsum) : null;
  const band = score === null ? null : [...BANDS].reverse().find((b) => score >= b.from)!;
  const idx = band ? BANDS.findIndex((b) => b.key === band.key) : -1;
  const next = idx >= 0 && idx < BANDS.length - 1 ? BANDS[idx + 1] : null;
  return {
    rating: score,
    band: band?.key ?? null,
    stars: score === null ? 0 : Math.max(1, Math.min(5, idx + 1)),
    nextBand: next?.key ?? null,
    pointsToNext: next && score !== null ? next.from - score : null,
    provisional: answered < RATING_MIN_QUESTIONS,
  };
}
