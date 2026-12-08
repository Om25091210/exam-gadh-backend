import { computeRating } from './mistake-log';

describe('computeRating', () => {
  it('has no rating before any answer', () => {
    expect(computeRating({ correct: 0, wrong: 0, testPcts: [], mastered: 0, pending: 0 })).toMatchObject({ rating: null, band: null, stars: 0 });
  });
  it('blends accuracy, test average and mastery', () => {
    const r = computeRating({ correct: 80, wrong: 20, testPcts: [60, 70], mastered: 5, pending: 5 });
    expect(r.rating).toBe(Math.round(0.5 * 80 + 0.3 * 65 + 0.2 * 50));
    expect(r.band).toBe('expert');
    expect(r.provisional).toBe(false);
  });
  it('ignores a missing mastery part and negative test averages', () => {
    const r = computeRating({ correct: 3, wrong: 3, testPcts: [-20], mastered: 0, pending: 0 });
    expect(r.rating).toBe(Math.round((0.5 * 50 + 0.3 * 0) / 0.8));
    expect(r.provisional).toBe(true);
    expect(r.nextBand).toBe('skilled');
  });
});
