import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AccessService } from '../../access/access.service';
import { ApiError } from '../../common/api-error';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { computeRating } from './mistake-log';
import { MeService } from './me.service';

export const mistakesQuery = z.object({
  state: z.enum(['pending', 'mastered']).default('pending'),
  topicCode: z.string().max(60).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const revisionBody = z.object({ count: z.number().int().min(5).max(30).default(10) });
const PAID_REVISION_MAX = 30;

@Injectable()
export class MistakesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly settings: SettingsService,
    private readonly clock: Clock,
    private readonly me: MeService,
  ) {}

  private visible(userId: string, now: Date): Prisma.UserMistakeWhereInput {
    return { userId, visibleAt: { lte: now } };
  }

  /** Counts for the profile card and the notebook header. */
  private async counts(userId: string, now: Date) {
    const [pending, mastered, topics] = await Promise.all([
      this.prisma.userMistake.count({ where: { ...this.visible(userId, now), masteredAt: null } }),
      this.prisma.userMistake.count({ where: { ...this.visible(userId, now), masteredAt: { not: null } } }),
      this.prisma.userMistake.groupBy({ by: ['topicCode'], where: { ...this.visible(userId, now), masteredAt: null, topicCode: { not: null } }, _count: { _all: true }, orderBy: { _count: { topicCode: 'desc' } }, take: 3 }),
    ]);
    const names = new Map((await this.prisma.topic.findMany({ where: { code: { in: topics.map((t) => t.topicCode!) } }, select: { code: true, nameEn: true, nameHi: true } })).map((t) => [t.code, t]));
    return { pending, mastered, weakTopics: topics.map((t) => ({ topicCode: t.topicCode!, nameEn: names.get(t.topicCode!)?.nameEn ?? t.topicCode!, nameHi: names.get(t.topicCode!)?.nameHi ?? t.topicCode!, count: t._count._all })) };
  }

  /** The student's rating and the numbers behind it. Everything they have ever answered counts, whatever their plan. */
  async progress(userId: string) {
    const now = this.clock.now();
    const [c, tests, battles, results] = await Promise.all([
      this.counts(userId, now),
      this.prisma.$queryRaw<Array<{ correct: bigint | null; wrong: bigint | null; n: bigint }>>`
        SELECT sum(r.correct) AS correct, sum(r.wrong) AS wrong, count(*) AS n FROM "AttemptResult" r WHERE r."userId" = ${userId}::uuid`,
      this.prisma.$queryRaw<Array<{ correct: bigint | null; answered: bigint | null; n: bigint }>>`
        SELECT sum(p.correct) AS correct,
               sum((SELECT count(*) FROM jsonb_array_elements(p.answers) e WHERE e->>'option' IS NOT NULL)) AS answered, count(*) AS n
        FROM "BattlePlayer" p JOIN "Battle" b ON b.id = p."battleId" AND b.status = 'finished' WHERE p."userId" = ${userId}::uuid`,
      this.prisma.attemptResult.findMany({ where: { userId, maxScore: { gt: 0 } }, orderBy: { submittedAt: 'desc' }, take: 30, select: { score: true, maxScore: true, submittedAt: true } }),
    ]);
    const tCorrect = Number(tests[0]?.correct ?? 0);
    const tWrong = Number(tests[0]?.wrong ?? 0);
    const bCorrect = Number(battles[0]?.correct ?? 0);
    const bAnswered = Number(battles[0]?.answered ?? 0);
    const correct = tCorrect + bCorrect;
    const wrong = tWrong + Math.max(0, bAnswered - bCorrect);
    const pcts = results.map((r) => Math.max(0, Math.min(100, (r.score / r.maxScore) * 100)));
    const rating = computeRating({ correct, wrong, testPcts: pcts, mastered: c.mastered, pending: c.pending });
    return {
      ...rating,
      accuracyPct: correct + wrong ? Math.round((correct / (correct + wrong)) * 100) : null,
      avgTestPct: pcts.length ? Math.round(pcts.reduce((n, x) => n + x, 0) / pcts.length) : null,
      testsTaken: Number(tests[0]?.n ?? 0),
      battlesPlayed: Number(battles[0]?.n ?? 0),
      questionsAnswered: correct + wrong,
      correct,
      wrong,
      trend: pcts.slice(0, 8).reverse().map((p) => Math.round(p)),
      mistakes: { pending: c.pending, mastered: c.mastered, weakTopics: c.weakTopics },
    };
  }

  /** The mistake notebook: free students see the newest few; a paid plan opens all of them. */
  async list(userId: string, q: z.infer<typeof mistakesQuery>) {
    const now = this.clock.now();
    const [paid, freeVisible, minForRevision, c] = await Promise.all([this.access.hasPaidAccess(userId), this.settings.get('mistakes.freeVisible'), this.settings.get('mistakes.minForRevision'), this.counts(userId, now)]);
    const where: Prisma.UserMistakeWhereInput = { ...this.visible(userId, now), masteredAt: q.state === 'pending' ? null : { not: null }, ...(q.topicCode ? { topicCode: q.topicCode } : {}) };
    const total = await this.prisma.userMistake.count({ where });
    // free: the window is the newest `freeVisible` mistakes; paid: everything, paged
    const cap = paid ? total : Math.min(total, freeVisible);
    const take = Math.max(0, Math.min(q.limit, cap - q.offset));
    const rows = take > 0 ? await this.prisma.userMistake.findMany({ where, orderBy: [{ lastWrongAt: 'desc' }, { questionId: 'asc' }], skip: q.offset, take }) : [];
    const qs = await this.prisma.question.findMany({ where: { id: { in: rows.map((r) => r.questionId) } }, include: { passage: true } });
    const byQ = new Map(qs.map((x) => [x.id, x]));
    const topics = new Map((await this.prisma.topic.findMany({ where: { code: { in: rows.flatMap((r) => (r.topicCode ? [r.topicCode] : [])) } }, select: { code: true, nameEn: true, nameHi: true } })).map((t) => [t.code, t]));
    const items = rows.flatMap((r) => {
      const x = byQ.get(r.questionId);
      if (!x) return [];
      const body = x.body as { en?: Record<string, unknown>; hi?: Record<string, unknown> };
      const t = r.topicCode ? topics.get(r.topicCode) : undefined;
      return [{ questionId: r.questionId, type: x.type, topicCode: r.topicCode, topicEn: t?.nameEn ?? null, topicHi: t?.nameHi ?? null, en: body.en ?? null, hi: body.hi ?? null, passage: x.passage ? (x.passage.body as { en?: string; hi?: string }) : null, correctOption: x.answer, wrongCount: r.wrongCount, lastWrongAt: r.lastWrongAt, source: r.lastSource, mastered: !!r.masteredAt }];
    });
    return {
      state: q.state,
      premium: paid,
      freeVisible,
      total,
      shown: paid ? total : cap,
      locked: paid ? 0 : Math.max(0, total - cap),
      pending: c.pending,
      mastered: c.mastered,
      minForRevision,
      canRevise: c.pending >= minForRevision,
      revisionSize: paid ? Math.min(PAID_REVISION_MAX, c.pending) : Math.min(freeVisible, c.pending),
      offset: q.offset,
      items,
    };
  }

  /** A revision test of open mistakes. Unlocks at `minForRevision`; a free student revises their newest few, a paid student up to 30. */
  async startRevision(userId: string, count: number) {
    const now = this.clock.now();
    const [paid, freeVisible, minForRevision] = await Promise.all([this.access.hasPaidAccess(userId), this.settings.get('mistakes.freeVisible'), this.settings.get('mistakes.minForRevision')]);
    const pending = await this.prisma.userMistake.count({ where: { ...this.visible(userId, now), masteredAt: null } });
    if (pending < minForRevision) throw new ApiError(409, 'NOT_ENOUGH_MISTAKES', `Revision opens after ${minForRevision} mistakes`, { have: pending, needed: minForRevision });
    const want = paid ? Math.min(count, PAID_REVISION_MAX) : Math.min(count, freeVisible);
    // newest first for a free student (the ones they can see); for a paid student the ones they keep getting wrong first
    const rows = await this.prisma.userMistake.findMany({
      where: { ...this.visible(userId, now), masteredAt: null },
      orderBy: paid ? [{ wrongCount: 'desc' }, { lastWrongAt: 'desc' }] : [{ lastWrongAt: 'desc' }],
      take: want * 2,
    });
    const live = new Set((await this.prisma.question.findMany({ where: { id: { in: rows.map((r) => r.questionId) }, status: 'published', type: 'single' }, select: { id: true } })).map((x) => x.id));
    const ids = rows.map((r) => r.questionId).filter((id) => live.has(id)).slice(0, want);
    if (ids.length < 3) throw new ApiError(409, 'NOT_ENOUGH_MISTAKES', 'Not enough questions to revise yet', { have: ids.length, needed: 3 });
    return this.me.buildPractice(userId, ids, null, { en: 'Mistake revision', hi: 'गलतियों का अभ्यास' });
  }
}
