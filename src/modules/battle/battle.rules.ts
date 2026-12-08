/** Rules of a 1-v-1 battle. Pure functions so they are easy to test; the server applies them, never the phone. */
export interface BattleConfig {
  questions: number;
  roundMs: number;
  countdownMs: number;
  revealMs: number;
  /** a student who waits this long is paired with a labelled practice partner */
  botAfterMs: number;
  /** battles a free student may play per day (India time) */
  freeDaily: number;
  /** battles a paid student may play per day */
  paidDaily: number;
}

export const BATTLE_DEFAULTS: BattleConfig = { questions: 10, roundMs: 15_000, countdownMs: 3_000, revealMs: 2_500, botAfterMs: 12_000, freeDaily: 1, paidDaily: 5 };

/** Reads optional overrides (used by tests to run a whole battle in a second). */
export function battleConfig(env: NodeJS.ProcessEnv = process.env): BattleConfig {
  const n = (k: string, d: number) => (env[k] && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    questions: n('BATTLE_QUESTIONS', BATTLE_DEFAULTS.questions),
    roundMs: n('BATTLE_ROUND_MS', BATTLE_DEFAULTS.roundMs),
    countdownMs: n('BATTLE_COUNTDOWN_MS', BATTLE_DEFAULTS.countdownMs),
    revealMs: n('BATTLE_REVEAL_MS', BATTLE_DEFAULTS.revealMs),
    botAfterMs: n('BATTLE_BOT_AFTER_MS', BATTLE_DEFAULTS.botAfterMs),
    freeDaily: n('BATTLE_FREE_DAILY', BATTLE_DEFAULTS.freeDaily),
    paidDaily: n('BATTLE_PAID_DAILY', BATTLE_DEFAULTS.paidDaily),
  };
}

export const BASE_POINTS = 10;
export const MAX_SPEED_BONUS = 5;
/** From this many correct answers in a row the round points are multiplied. */
export const STREAK_FROM = 3;
export const STREAK_MULTIPLIER = 1.5;

/** A correct answer earns 10 plus up to 5 for speed; the third correct answer in a row (and after) earns 1.5x. */
export function roundPoints(a: { correct: boolean; ms: number; roundMs: number; streakBefore: number }): { points: number; streak: number } {
  if (!a.correct) return { points: 0, streak: 0 };
  const speed = Math.round(MAX_SPEED_BONUS * Math.max(0, 1 - a.ms / a.roundMs));
  const streak = a.streakBefore + 1;
  let points = BASE_POINTS + speed;
  if (streak >= STREAK_FROM) points = Math.round(points * STREAK_MULTIPLIER);
  return { points, streak };
}

export interface Tally {
  score: number;
  correct: number;
  totalMs: number;
}
export type Outcome = 'win' | 'loss' | 'draw';

/** Higher score wins; then more correct answers; otherwise it is a draw. */
export function outcomeOf(me: Tally, other: Tally): Outcome {
  if (me.score !== other.score) return me.score > other.score ? 'win' : 'loss';
  if (me.correct !== other.correct) return me.correct > other.correct ? 'win' : 'loss';
  return 'draw';
}

/** Battle points. A practice partner pays less, so bot games cannot be farmed for the leaderboard. */
export function rewardPoints(result: Outcome, vsBot: boolean): number {
  if (result === 'win') return vsBot ? 15 : 25;
  if (result === 'draw') return vsBot ? 5 : 10;
  return 0;
}

/** How far apart two ratings may be to be paired, widening the longer they wait. */
export function matchWindow(waitedMs: number): number {
  return 150 + Math.floor(waitedMs / 1000) * 40;
}

// ---------------------------------------------------------------- adaptive difficulty
/** 0 easy, 1 easy+medium, 2 medium, 3 medium+hard, 4 hard. Everybody starts at 0; the server moves them up and down. */
export const TIER_COUNT = 5;
export const TIER_KEYS = ['easy', 'easy_medium', 'medium', 'medium_hard', 'hard'] as const;
export interface TierStat {
  c: number;
  t: number;
}
const STATS_KEPT = 5;

/** How many questions of each difficulty (1 easy, 2 medium, 3 hard) a battle at this tier has. */
export function difficultyMix(tier: number, n: number): { 1: number; 2: number; 3: number } {
  const half = Math.floor(n / 2);
  switch (tier) {
    case 0: return { 1: n, 2: 0, 3: 0 };
    case 1: return { 1: n - half, 2: half, 3: 0 };
    case 2: return { 1: 0, 2: n, 3: 0 };
    case 3: return { 1: 0, 2: n - half, 3: half };
    default: return { 1: 0, 2: 0, 3: n };
  }
}

const acc = (s: TierStat[]) => {
  const t = s.reduce((n, x) => n + x.t, 0);
  return t ? s.reduce((n, x) => n + x.c, 0) / t : 0;
};
export const total = (s: TierStat[]) => s.reduce((n, x) => n + x.t, 0);

/**
 * Moves a student between tiers after a battle, from how they have been doing at their current tier:
 * 5 easy battles with a good score -> medium (an average score -> a mix of easy and medium);
 * 15+ medium questions with a good score -> hard (average -> a mix of medium and hard); a poor run steps them back down.
 */
export function nextTier(tier: number, history: TierStat[]): { tier: number; stats: TierStat[] } {
  const stats = history.slice(-STATS_KEPT);
  const move = (to: number) => ({ tier: to, stats: [] as TierStat[] });
  const stay = { tier, stats };
  switch (tier) {
    case 0: {
      if (stats.length < 5) return stay;
      const a = acc(stats);
      return a >= 0.75 ? move(2) : a >= 0.5 ? move(1) : stay;
    }
    case 1: {
      if (stats.length < 3) return stay;
      const a = acc(stats.slice(-3));
      return a >= 0.75 ? move(2) : a < 0.4 ? move(0) : stay;
    }
    case 2: {
      if (total(stats) < 15) return stay;
      const a = acc(stats);
      return a >= 0.75 ? move(4) : a >= 0.55 ? move(3) : a < 0.4 ? move(1) : stay;
    }
    case 3: {
      if (stats.length < 3) return stay;
      const a = acc(stats.slice(-3));
      return a >= 0.75 ? move(4) : a < 0.45 ? move(2) : stay;
    }
    default: {
      if (stats.length < 3) return stay;
      return acc(stats.slice(-3)) < 0.5 ? move(3) : stay;
    }
  }
}

/** The tier a battle between two students is played at: their average, rounded down so the weaker player is not crushed. */
export function sharedTier(a: number, b: number): number {
  return Math.floor((a + b) / 2);
}

/** Chance that the practice partner answers correctly: a fair opponent for the tier. */
export function botAccuracy(tier: number): number {
  return [0.62, 0.66, 0.7, 0.72, 0.75][tier] ?? 0.7;
}
