import request from 'supertest';
import { NotificationJobs } from '../src/modules/notifications/notification-jobs';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy, makeTest } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb, signedInAdmin } from './helpers';
import { INestApplication } from '@nestjs/common';

describe('banners, the student\'s exam, live tests', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  let jobs: NotificationJobs;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); jobs = app.get(NotificationJobs); });
  afterAll(() => app.close());
  beforeEach(async () => {
    clock.set(new Date('2026-12-14T03:00:00Z')); // Monday 08:30 IST
    await resetDb(prisma);
    await baseTaxonomy(prisma);
    await prisma.exam.create({ data: { id: 'si', nameEn: 'SI', nameHi: 'एसआई', shortEn: 'SI', shortHi: 'एसआई', sort: 2 } });
  });
  const http = () => request(app.getHttpServer());
  async function student(sub: string) {
    const r = await login(app, sub);
    return { h: bearer(r.body.accessToken), id: r.body.user.id as string };
  }

  it('shows only live, in-window banners for the student\'s exam, in order, and an empty list when there are none', async () => {
    const s = await student('a');
    expect((await http().get('/v1/banners').set(s.h).expect(200)).body).toEqual([]);
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const base = { titleEn: 'Sale', titleHi: 'सेल', imageKey: 'public/banners/a.jpg', action: 'plans', status: 'published' };
    const post = (b: Record<string, unknown>) => http().post('/v1/admin/banners').set(admin.headers).send({ ...base, ...b });
    await post({ sort: 2 }).expect(201);
    await post({ titleEn: 'First', sort: 1, action: 'daily_quiz' }).expect(201);
    await post({ titleEn: 'Draft', status: 'draft' }).expect(201);
    await post({ titleEn: 'Later', startsAt: '2026-12-20T00:00:00Z' }).expect(201);
    await post({ titleEn: 'Over', startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-10T00:00:00Z' }).expect(201);
    await post({ titleEn: 'SI only', examId: 'si' }).expect(201);
    await post({ titleEn: 'Bad link', action: 'link' }).expect(400);
    await post({ titleEn: 'Bad window', startsAt: '2026-12-15T00:00:00Z', endsAt: '2026-12-14T00:00:00Z' }).expect(400);
    const list = (await http().get('/v1/banners').set(s.h).expect(200)).body;
    expect(list.map((b: { titleEn: string }) => b.titleEn)).toEqual(['First', 'Sale']); // no exam chosen: only banners for everybody
    expect(list[0]).toMatchObject({ action: 'daily_quiz', linkUrl: null });
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'cgpsc' }).expect(200);
    expect((await http().get('/v1/banners').set(s.h).expect(200)).body.map((b: { titleEn: string }) => b.titleEn)).toEqual(['First', 'Sale']);
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'si' }).expect(200);
    expect((await http().get('/v1/banners').set(s.h).expect(200)).body.map((b: { titleEn: string }) => b.titleEn)).toEqual(['SI only', 'First', 'Sale']);
    clock.set(new Date('2026-12-21T00:00:00Z'));
    expect((await http().get('/v1/banners').set(s.h).expect(200)).body.map((b: { titleEn: string }) => b.titleEn)).toContain('Later');
  });

  it('every list follows the exam the student chose', async () => {
    const s = await student('a');
    const a = await makeTest(prisma, { n: 3, title: 'CG test' });
    const other = await makeTest(prisma, { n: 3, title: 'SI test' });
    await prisma.test.update({ where: { id: other.testId }, data: { examId: 'si' } });
    const titles = async () => (await http().get('/v1/tests').set(s.h).expect(200)).body.items.map((t: { titleEn: string }) => t.titleEn).sort();
    expect(await titles()).toEqual(['CG test', 'SI test']); // no exam chosen yet: everything
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'si' }).expect(200);
    expect(await titles()).toEqual(['SI test']);
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'cgpsc' }).expect(200);
    expect(await titles()).toEqual(['CG test']);
    expect((await http().get('/v1/tests/hub').set(s.h).expect(200)).body.full.gs.total).toBe(1);
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'nope' }).expect(400);
    expect(a.testId).toBeTruthy();
  });

  it('live tests: announced once, countdown values, one sitting, leaderboard opens the next day at midnight IST', async () => {
    const a = await student('a');
    const b = await student('b');
    await http().patch('/v1/me').set(a.h).send({ targetExam: 'cgpsc' }).expect(200);
    const startsAt = new Date('2026-12-14T13:30:00Z'); // 19:00 IST
    const endsAt = new Date('2026-12-14T14:00:00Z');
    const t = await makeTest(prisma, { n: 3, mode: 'live', kind: 'live', startsAt, endsAt, durationMin: 20, title: 'Sunday live' });
    await prisma.testVersion.update({ where: { id: t.versionId }, data: { publishedAt: clock.now() } });
    await jobs.runOnce();
    await jobs.runOnce();
    for (const u of [a, b]) expect(await prisma.notification.count({ where: { userId: u.id, kind: 'live_new' } })).toBe(1);
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: a.id, kind: 'live_new' } });
    expect(n.bodyEn).toContain('14 Dec, 7:00 PM IST');
    expect(n.data).toMatchObject({ screen: 'live' });

    let board = (await http().get('/v1/tests/live').set(a.h).expect(200)).body;
    expect(board.items[0]).toMatchObject({ id: t.testId, state: 'upcoming', mine: null });
    expect(new Date(board.items[0].finishAt).getTime()).toBe(endsAt.getTime()); // entry deadline is later than start + 20 min
    clock.set(new Date('2026-12-14T13:45:00Z'));
    board = (await http().get('/v1/tests/live').set(a.h).expect(200)).body;
    expect(board.items[0].state).toBe('open');
    const att = (await http().post(`/v1/tests/${t.testId}/attempts`).set(a.h).send({}).expect(200)).body;
    await http().post(`/v1/attempts/${att.attemptId}/submit`).set(a.h).send({ submitKey: 'k1', answers: [] }).expect(200);
    expect((await http().post(`/v1/tests/${t.testId}/attempts`).set(a.h).send({}).expect(409)).body.error.code).toBe('ATTEMPT_LIMIT');
    expect((await http().get(`/v1/tests/${t.testId}/leaderboard`).set(a.h).expect(200)).body.released).toBe(false);
    clock.set(new Date('2026-12-14T16:00:00Z')); // 21:30 IST, same day
    board = (await http().get('/v1/tests/live').set(a.h).expect(200)).body;
    expect(board.items[0]).toMatchObject({ state: 'ended', leaderboardOpen: false, mine: { submitted: true } });
    expect((await http().post(`/v1/tests/${t.testId}/attempts`).set(b.h).send({}).expect(409)).body.error.code).toBe('LIVE_ENDED');
    expect((await http().get(`/v1/tests/${t.testId}/leaderboard`).set(a.h).expect(200)).body.released).toBe(false);
    clock.set(new Date('2026-12-14T18:31:00Z')); // 00:01 IST, the second day
    const lb = (await http().get(`/v1/tests/${t.testId}/leaderboard`).set(a.h).expect(200)).body;
    expect(lb.released).toBe(true);
    expect(lb.entries).toHaveLength(1);
  });
});
