import { difficultyMix, matchWindow, nextTier, outcomeOf, rewardPoints, roundPoints } from './battle.rules';

describe('battle rules', () => {
  it('a wrong or missing answer earns nothing and breaks the streak', () => {
    expect(roundPoints({ correct: false, ms: 1000, roundMs: 15000, streakBefore: 4 })).toEqual({ points: 0, streak: 0 });
  });
  it('a correct answer earns 10 plus up to 5 for speed', () => {
    expect(roundPoints({ correct: true, ms: 0, roundMs: 15000, streakBefore: 0 })).toEqual({ points: 15, streak: 1 });
    expect(roundPoints({ correct: true, ms: 15000, roundMs: 15000, streakBefore: 0 })).toEqual({ points: 10, streak: 1 });
    expect(roundPoints({ correct: true, ms: 7500, roundMs: 15000, streakBefore: 0 }).points).toBe(13);
  });
  it('the third correct answer in a row (and after) is multiplied by 1.5', () => {
    expect(roundPoints({ correct: true, ms: 15000, roundMs: 15000, streakBefore: 1 })).toEqual({ points: 10, streak: 2 });
    expect(roundPoints({ correct: true, ms: 15000, roundMs: 15000, streakBefore: 2 })).toEqual({ points: 15, streak: 3 });
    expect(roundPoints({ correct: true, ms: 0, roundMs: 15000, streakBefore: 5 }).points).toBe(23);
  });
  it('higher score wins, then more correct answers, otherwise a draw', () => {
    expect(outcomeOf({ score: 50, correct: 4, totalMs: 9 }, { score: 40, correct: 5, totalMs: 1 })).toBe('win');
    expect(outcomeOf({ score: 40, correct: 4, totalMs: 9 }, { score: 40, correct: 5, totalMs: 1 })).toBe('loss');
    expect(outcomeOf({ score: 40, correct: 4, totalMs: 9 }, { score: 40, correct: 4, totalMs: 1 })).toBe('draw');
  });
  it('wins pay points, losses pay nothing, and a practice partner pays less', () => {
    expect(rewardPoints('win', false)).toBe(25);
    expect(rewardPoints('draw', false)).toBe(10);
    expect(rewardPoints('loss', false)).toBe(0);
    expect(rewardPoints('win', true)).toBe(15);
  });
  it('the matching window widens with waiting time', () => {
    expect(matchWindow(0)).toBe(150);
    expect(matchWindow(10_000)).toBe(550);
  });

  describe('adaptive difficulty', () => {
    const run = (c: number, t = 10, n = 1) => Array.from({ length: n }, () => ({ c, t }));
    it('mixes questions by tier', () => {
      expect(difficultyMix(0, 10)).toEqual({ 1: 10, 2: 0, 3: 0 });
      expect(difficultyMix(1, 10)).toEqual({ 1: 5, 2: 5, 3: 0 });
      expect(difficultyMix(3, 10)).toEqual({ 1: 0, 2: 5, 3: 5 });
      expect(difficultyMix(4, 10)).toEqual({ 1: 0, 2: 0, 3: 10 });
    });
    it('a new student stays on easy for the first five battles', () => {
      expect(nextTier(0, run(10, 10, 4)).tier).toBe(0);
    });
    it('five good easy battles move up to medium, average ones to a mix, poor ones stay', () => {
      expect(nextTier(0, run(8, 10, 5)).tier).toBe(2);
      expect(nextTier(0, run(6, 10, 5)).tier).toBe(1);
      expect(nextTier(0, run(3, 10, 5)).tier).toBe(0);
    });
    it('15 medium questions decide the step to hard', () => {
      expect(nextTier(2, run(8, 10, 1)).tier).toBe(2); // only 10 questions so far
      expect(nextTier(2, run(8, 10, 2)).tier).toBe(4);
      expect(nextTier(2, run(6, 10, 2)).tier).toBe(3);
      expect(nextTier(2, run(3, 10, 2)).tier).toBe(1);
    });
    it('a poor run on hard steps back down and the history resets on a move', () => {
      expect(nextTier(4, run(3, 10, 3)).tier).toBe(3);
      expect(nextTier(0, run(9, 10, 5)).stats).toEqual([]);
    });
  });
});
