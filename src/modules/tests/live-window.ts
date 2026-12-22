import { nextIstMidnight } from '../../common/ist';

interface Window {
  startsAt: Date | null;
  endsAt: Date | null;
  durationMin: number;
}

/** When the last person can still be writing the test: everyone finishes together, so start + duration (or the entry deadline, whichever is later). */
export function liveFinishAt(v: Window): Date | null {
  const byDuration = v.startsAt ? new Date(v.startsAt.getTime() + v.durationMin * 60_000) : null;
  if (byDuration && v.endsAt) return byDuration > v.endsAt ? byDuration : v.endsAt;
  return byDuration ?? v.endsAt;
}

/** The leaderboard opens at midnight (India) after the test has finished: the second day. */
export function leaderboardOpensAt(v: Window): Date | null {
  const end = liveFinishAt(v);
  return end ? nextIstMidnight(end) : null;
}
