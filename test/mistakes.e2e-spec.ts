import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy, makeTest } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb } from './helpers';

describe('mistake notebook, rating and revision', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => ({ app, prisma, clock } = await createApp()));
  afterAll(() => app.close());
  beforeEach(async () => {
    clock.reset();
    await resetDb(prisma);
    await baseTaxonomy(prisma);
  });
  const http = () => request(app.getHttpServer());
  async function student(sub = 'stu') {
    const r = await login(app, sub, `device-${sub}-1`, 'android', 'Asha Verma');
    return { h: bearer(r.body.accessToken), id: r.body.user.id as string };
  }
  type T = Awaited<ReturnType<typeof makeTest>>;
  async function take(s: { h: Record<string, string> }, t: T, pick: (i: number) => number | null) {
    const a = (await http().post(`/v1/tests/${t.testId}/attempts`).set(s.h).set('x-client-id', 'tab').send({}).expect(200)).body;
    const answers = t.tvqIds.map((qid, i) => ({ qid, selected: pick(i), visited: true, timeSpentSec: 30, seq: 1 })).filter((x) => x.selected !== null);
    await http().put(`/v1/attempts/${a.attemptId}/state`).set(s.h).set('x-client-id', 'tab').send({ seq: 1, answers }).expect(200);
    await http().post(`/v1/attempts/${a.attemptId}/submit`).set(s.h).send({ submitKey: 'k' }).expect(200);
    return a.attemptId as string;
  }
  const right = (i: number) => i % 4; // makeTest: question i has correct option i % 4
  const wrong = (i: number) => (i + 1) % 4;

  it('has no rating and no mistakes before the first test', async () => {
    const s = await student();
    const p = (await http().get('/v1/me/progress').set(s.h).expect(200)).body;
    expect(p).toMatchObject({ rating: null, stars: 0, questionsAnswered: 0, mistakes: { pending: 0, mastered: 0 } });
    const m = (await http().get('/v1/me/mistakes').set(s.h).expect(200)).body;
    expect(m).toMatchObject({ total: 0, canRevise: false, items: [] });
  });

  it('collects wrong answers, rates the student, and shows free students only the newest five', async () => {
    const s = await student();
    const t = await makeTest(prisma, { n: 12 });
    await take(s, t, (i) => (i < 11 ? wrong(i) : right(i))); // 11 wrong, 1 right
    const p = (await http().get('/v1/me/progress').set(s.h).expect(200)).body;
    expect(p).toMatchObject({ questionsAnswered: 12, correct: 1, wrong: 11, accuracyPct: 8, testsTaken: 1, mistakes: { pending: 11, mastered: 0 } });
    expect(p.rating).toBeGreaterThanOrEqual(0);
    expect(p.band).toBe('beginner');
    const m = (await http().get('/v1/me/mistakes').set(s.h).expect(200)).body;
    expect(m).toMatchObject({ premium: false, total: 11, shown: 5, locked: 6, canRevise: true, revisionSize: 5 });
    expect(m.items).toHaveLength(5);
    expect(m.items[0]).toMatchObject({ mastered: false, wrongCount: 1, source: 'test' });
    expect(m.items[0].en.explanation).toBeDefined();
    expect(typeof m.items[0].correctOption).toBe('number');
    // asking for the next page does not leak the locked ones
    const page2 = (await http().get('/v1/me/mistakes?offset=5').set(s.h).expect(200)).body;
    expect(page2.items).toHaveLength(0);
  });

  it('a paid student sees every mistake, and revision unlocks only at ten', async () => {
    const s = await student();
    await prisma.plan.create({ data: { id: 'pro', nameEn: 'Pro', nameHi: 'Pro', prices: { '3': 399 } } });
    await prisma.entitlement.create({ data: { userId: s.id, planId: 'pro', endsAt: new Date(Date.now() + 86_400_000), source: 'payment' } });
    const t = await makeTest(prisma, { n: 9 });
    await take(s, t, (i) => wrong(i));
    const early = await http().post('/v1/me/mistakes/revision').set(s.h).send({}).expect(409);
    expect(early.body.error.code).toBe('NOT_ENOUGH_MISTAKES');
    const t2 = await makeTest(prisma, { n: 4 });
    await take(s, t2, (i) => wrong(i));
    const m = (await http().get('/v1/me/mistakes?limit=50').set(s.h).expect(200)).body;
    expect(m).toMatchObject({ premium: true, total: 13, locked: 0, canRevise: true });
    expect(m.items).toHaveLength(13);
    const rev = (await http().post('/v1/me/mistakes/revision').set(s.h).send({ count: 10 }).expect(200)).body;
    expect(rev.questions).toBe(10);
    // taking the revision test and getting some right marks them mastered
    const test = await prisma.test.findUniqueOrThrow({ where: { id: rev.testId } });
    expect(test.ownerUserId).toBe(s.id);
    const v = await prisma.testVersion.findFirstOrThrow({ where: { testId: rev.testId }, include: { questions: { orderBy: { position: 'asc' } } } });
    const a = (await http().post(`/v1/tests/${rev.testId}/attempts`).set(s.h).set('x-client-id', 'tab').send({}).expect(200)).body;
    const answers = v.questions.map((q, i) => ({ qid: q.id, selected: i < 4 ? (q.snapshot as unknown as { answer: number }).answer : ((q.snapshot as unknown as { answer: number }).answer + 1) % 4, visited: true, timeSpentSec: 5, seq: 1 }));
    await http().put(`/v1/attempts/${a.attemptId}/state`).set(s.h).set('x-client-id', 'tab').send({ seq: 1, answers }).expect(200);
    await http().post(`/v1/attempts/${a.attemptId}/submit`).set(s.h).send({ submitKey: 'k2' }).expect(200);
    const after = (await http().get('/v1/me/progress').set(s.h).expect(200)).body;
    expect(after.mistakes).toMatchObject({ mastered: 4, pending: 9 });
    const wrongAgain = await prisma.userMistake.findMany({ where: { userId: s.id, wrongCount: 2 } });
    expect(wrongAgain).toHaveLength(6);
  });

  it('keeps a mistake from a test with a delayed result hidden until it is released', async () => {
    const s = await student();
    const t = await makeTest(prisma, { n: 6, resultReleaseAt: new Date(clock.now().getTime() + 3_600_000) });
    await take(s, t, (i) => wrong(i));
    expect((await http().get('/v1/me/mistakes').set(s.h).expect(200)).body.total).toBe(0);
    clock.advance(2 * 3_600_000);
    expect((await http().get('/v1/me/mistakes').set(s.h).expect(200)).body.total).toBe(6);
  });
});
