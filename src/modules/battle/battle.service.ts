import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AccessService } from '../../access/access.service';
import { PrismaService } from '../../prisma/prisma.service';
import { displayName } from '../attempts/results.service';
import { QuestionBody } from '../questions/question.schemas';
import { istDayStartOf } from '../../common/ist';
import { Clock } from '../../common/clock';
import { logAnswers } from '../student-me/mistake-log';
import { battleConfig, BattleConfig, difficultyMix, nextTier, Outcome, TIER_KEYS, TierStat, total } from './battle.rules';

export interface BattleQuestion {
  id: string;
  type: string;
  body: QuestionBody;
  answer: number;
}

export interface FinishedPlayer {
  userId: string | null;
  isBot: boolean;
  score: number;
  correct: number;
  totalMs: number;
  answers: unknown[];
  result: Outcome;
  pointsDelta: number;
  bestStreak: number;
}

const CG_EXAMS = (process.env.BATTLE_CG_EXAMS ?? '002').split(',').map((x) => x.trim()).filter(Boolean);

@Injectable()
export class BattleService {
  readonly config: BattleConfig = battleConfig();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly clock: Clock,
  ) {}

  /** Battles per day (India time): a free student gets one, a paid student five. */
  async quota(userId: string) {
    const now = this.clock.now();
    const start = istDayStartOf(now);
    const [paid, used] = await Promise.all([
      this.access.hasPaidAccess(userId),
      this.prisma.battlePlayer.count({ where: { userId, battle: { status: { not: 'cancelled' }, startedAt: { gte: start } } } }),
    ]);
    const limit = paid ? this.config.paidDaily : this.config.freeDaily;
    const left = Math.max(0, limit - used);
    return { paid, used, limit, left, canPlay: left > 0, resetsAt: new Date(start.getTime() + 86_400_000).toISOString(), blocked: left > 0 ? null : paid ? ('daily_cap' as const) : ('upgrade' as const) };
  }

  /** Where the student is on the easy -> hard ladder and how close they are to the next step. */
  levelOf(r: { tier: number; tierStats: unknown }) {
    const stats = (Array.isArray(r.tierStats) ? r.tierStats : []) as TierStat[];
    const need = r.tier === 2 ? 15 : r.tier === 0 ? 5 : 3;
    const have = r.tier === 2 ? total(stats) : stats.length;
    const t = total(stats);
    return { tier: r.tier, key: TIER_KEYS[r.tier] ?? 'easy', progress: Math.min(1, have / need), unit: r.tier === 2 ? 'questions' : 'battles', have: Math.min(have, need), need, accuracyPct: t ? Math.round((stats.reduce((n, x) => n + x.c, 0) / t) * 100) : null };
  }

  async rating(userId: string) {
    return (await this.prisma.battleRating.findUnique({ where: { userId } })) ?? { userId, points: 0, played: 0, wins: 0, losses: 0, draws: 0, bestStreak: 0, tier: 0, tierStats: [] as unknown, updatedAt: new Date() };
  }

  async me(userId: string) {
    const [q, r] = await Promise.all([this.quota(userId), this.rating(userId)]);
    return { points: r.points, played: r.played, wins: r.wins, losses: r.losses, draws: r.draws, bestStreak: r.bestStreak, level: this.levelOf(r), ...q };
  }

  /**
   * Random published single-answer questions for the tier (optionally from one topic): easy / medium / hard in the proportions of the tier,
   * avoiding what the players saw in their last few battles. Falls back to nearby difficulties when the bank is thin. Null when it is too small.
   */
  async pickQuestions(topicCode: string | null, tier: number, userIds: string[] = []): Promise<BattleQuestion[] | null> {
    const n = this.config.questions;
    // Battles draw from the whole question bank, whichever exam a question was added under: general knowledge is common to every
    // exam. Only Chhattisgarh-specific topics are kept for the exam(s) that ask them (CGPSC), and only when every player is on one.
    const exams = userIds.length ? (await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { targetExam: true } })).map((u) => u.targetExam) : [];
    const cgOk = exams.length === 0 || exams.every((e) => !!e && CG_EXAMS.includes(e));
    const recent = userIds.length
      ? (await this.prisma.battle.findMany({ where: { status: { not: 'cancelled' }, players: { some: { userId: { in: userIds } } } }, orderBy: { startedAt: 'desc' }, take: 6, select: { questionIds: true } })).flatMap((b) => b.questionIds)
      : [];
    const draw = (difficulty: number | null, take: number, skip: string[]) =>
      take <= 0
        ? Promise.resolve([] as string[])
        : this.prisma.$queryRaw<Array<{ id: string }>>`
            SELECT q.id FROM "Question" q JOIN "Topic" t ON t.code = q."topicCode"
            WHERE q.status = 'published' AND q.type = 'single'
              -- a battle round is 10 seconds: only quick factual questions (no maths, reasoning or language passages,
              -- no pictures, no long stems or options, no arithmetic to work out)
              AND COALESCE(t.area, '') NOT IN ('maths', 'reasoning', 'language')
              AND q."passageId" IS NULL AND q."imageKey" IS NULL
              AND char_length(COALESCE(q.body->'en'->>'stem', '')) <= 170 AND char_length(COALESCE(q.body->'hi'->>'stem', '')) <= 170
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(q.body->'en'->'options', '[]'::jsonb) || COALESCE(q.body->'hi'->'options', '[]'::jsonb)) o WHERE char_length(o) > 60)
              AND COALESCE(q.body->'en'->>'stem', q.body->'hi'->>'stem', '') !~ '[0-9][0-9.,]*\s*[-+*/x×÷%]\s*[0-9]'
              AND (${cgOk}::boolean OR COALESCE(t.area, '') <> 'cg_gs')
              AND (${difficulty}::int IS NULL OR q.difficulty = ${difficulty}::int)
              AND (${topicCode}::text IS NULL OR q."topicCode" = ${topicCode}::text)
              AND NOT (q.id::text = ANY(${skip}::text[]))
            ORDER BY random() LIMIT ${take}`.then((r) => r.map((x) => x.id));
    const mix = difficultyMix(tier, n);
    const chosen: string[] = [];
    for (const d of [1, 2, 3] as const) chosen.push(...(await draw(d, mix[d], [...recent, ...chosen])));
    // short on the wanted difficulty: top up from anywhere (first without repeats, then allowing them)
    if (chosen.length < n) chosen.push(...(await draw(null, n - chosen.length, [...recent, ...chosen])));
    if (chosen.length < n) chosen.push(...(await draw(null, n - chosen.length, chosen)));
    if (chosen.length < n) return null;
    const rows = await this.prisma.question.findMany({ where: { id: { in: chosen } }, select: { id: true, type: true, body: true, answer: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return shuffle(chosen).map((id) => {
      const r = byId.get(id)!;
      return { id: r.id, type: r.type, body: r.body as unknown as QuestionBody, answer: r.answer };
    });
  }

  async createBattle(input: { mode: 'human' | 'bot'; topicCode: string | null; tier: number; questionIds: string[]; roundMs: number; players: Array<{ userId: string | null; isBot: boolean; displayName: string }> }) {
    return this.prisma.battle.create({
      data: { mode: input.mode, topicCode: input.topicCode, tier: input.tier, startedAt: this.clock.now(), questionIds: input.questionIds, roundMs: input.roundMs, players: { create: input.players.map((p) => ({ userId: p.userId, isBot: p.isBot, displayName: p.displayName })) } },
      include: { players: true },
    });
  }

  /** One transaction: the battle row, both player rows and the students' ratings move together. */
  async finishBattle(battleId: string, players: Array<FinishedPlayer & { rowId: string }>) {
    await this.prisma.$transaction(async (tx) => {
      const finishedAt = this.clock.now();
      const battle = await tx.battle.update({ where: { id: battleId }, data: { status: 'finished', finishedAt }, select: { questionIds: true } });
      const topics = new Map((await tx.question.findMany({ where: { id: { in: battle.questionIds } }, select: { id: true, topicCode: true } })).map((q) => [q.id, q.topicCode]));
      for (const p of players) {
        await tx.battlePlayer.update({ where: { id: p.rowId }, data: { score: p.score, correct: p.correct, totalTimeMs: p.totalMs, answers: p.answers as Prisma.InputJsonValue, result: p.result, pointsDelta: p.pointsDelta } });
        if (!p.userId) continue;
        await tx.battleRating.upsert({
          where: { userId: p.userId },
          create: { userId: p.userId, points: p.pointsDelta, played: 1, wins: p.result === 'win' ? 1 : 0, losses: p.result === 'loss' ? 1 : 0, draws: p.result === 'draw' ? 1 : 0, bestStreak: p.bestStreak },
          update: { points: { increment: p.pointsDelta }, played: { increment: 1 }, wins: { increment: p.result === 'win' ? 1 : 0 }, losses: { increment: p.result === 'loss' ? 1 : 0 }, draws: { increment: p.result === 'draw' ? 1 : 0 } },
        });
        await tx.$executeRaw`UPDATE "BattleRating" SET "bestStreak" = GREATEST("bestStreak", ${p.bestStreak}) WHERE "userId" = ${p.userId}::uuid`;
        // adaptive difficulty: move the student up or down the ladder from how they did
        const r = await tx.battleRating.findUniqueOrThrow({ where: { userId: p.userId } });
        const stats = [...((Array.isArray(r.tierStats) ? r.tierStats : []) as unknown as TierStat[]), { c: p.correct, t: battle.questionIds.length }];
        const moved = nextTier(r.tier, stats);
        await tx.battleRating.update({ where: { userId: p.userId }, data: { tier: moved.tier, tierStats: moved.stats as unknown as Prisma.InputJsonValue } });
        // wrong answers go to the mistake notebook (an unanswered question is not a mistake)
        const outcomes = (p.answers as Array<{ i: number; option: number | null; correct: boolean }>)
          .filter((a) => a.option !== null && battle.questionIds[a.i])
          .map((a) => ({ questionId: battle.questionIds[a.i], topicCode: topics.get(battle.questionIds[a.i]) ?? null, correct: a.correct }));
        await logAnswers(tx, p.userId, 'battle', outcomes, finishedAt);
      }
    });
  }

  async cancelBattle(battleId: string) {
    await this.prisma.battle.update({ where: { id: battleId }, data: { status: 'cancelled', finishedAt: new Date() } }).catch(() => undefined);
  }

  async history(userId: string) {
    const rows = await this.prisma.battlePlayer.findMany({
      where: { userId, battle: { status: 'finished' } },
      orderBy: { battle: { finishedAt: 'desc' } },
      take: 20,
      include: { battle: { include: { players: true } } },
    });
    return rows.map((r) => {
      const other = r.battle.players.find((p) => p.id !== r.id);
      return { battleId: r.battleId, finishedAt: r.battle.finishedAt, result: r.result, score: r.score, correct: r.correct, pointsDelta: r.pointsDelta, opponent: other ? { name: other.displayName, isBot: other.isBot, score: other.score } : null };
    });
  }

  async leaderboard(userId: string, limit = 50) {
    const rows = await this.prisma.battleRating.findMany({ where: { played: { gt: 0 }, user: { showOnLeaderboard: true } }, orderBy: [{ points: 'desc' }, { wins: 'desc' }], take: limit, include: { user: { select: { name: true, avatarUrl: true } } } });
    const mine = await this.prisma.battleRating.findUnique({ where: { userId } });
    const myRank = mine ? (await this.prisma.battleRating.count({ where: { points: { gt: mine.points } } })) + 1 : null;
    return {
      entries: rows.map((r, i) => ({ rank: i + 1, name: displayName(r.user.name), avatarUrl: r.user.avatarUrl, points: r.points, played: r.played, wins: r.wins, isMe: r.userId === userId })),
      me: mine ? { rank: myRank, points: mine.points, played: mine.played, wins: mine.wins } : null,
    };
  }
}

function shuffle<T>(a: T[]): T[] {
  const x = [...a];
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
}
