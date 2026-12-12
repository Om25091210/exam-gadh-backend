import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { NotificationJobs } from '../src/modules/notifications/notification-jobs';
import { istDateString } from '../src/common/ist';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy, makeTest } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb, signedInAdmin } from './helpers';

describe('phone notifications: devices, daily quiz, 10 AM nudge', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  let jobs: NotificationJobs;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); jobs = app.get(NotificationJobs); });
  afterAll(() => app.close());
  beforeEach(async () => {
    clock.set(new Date('2026-12-14T03:00:00Z')); // 08:30 IST, a Monday
    await resetDb(prisma);
    await baseTaxonomy(prisma);
    await prisma.plan.create({ data: { id: 'pass', nameEn: 'Pass', nameHi: 'पास', prices: { '3': 1 } } });
  });
  const http = () => request(app.getHttpServer());
  async function student(sub: string, paid = false) {
    const r = await login(app, sub);
    if (paid) await prisma.entitlement.create({ data: { userId: r.body.user.id, planId: 'pass', endsAt: new Date(Date.now() + 864e5), source: 'admin' } });
    return { h: bearer(r.body.accessToken), id: r.body.user.id as string };
  }
  const inbox = (userId: string, kind: string) => prisma.notification.count({ where: { userId, kind } });

  it('stores a phone token, moves it to whoever signs in on that phone, and forgets it on sign-out', async () => {
    const a = await student('a');
    const b = await student('b');
    const token = 'fcm-token-'.padEnd(60, 'x');
    await http().post('/v1/notifications/devices').set(a.h).send({ token, platform: 'android' }).expect(204);
    await http().post('/v1/notifications/devices').set(a.h).send({ token: 'short' }).expect(400);
    await http().post('/v1/notifications/devices').set(b.h).send({ token }).expect(204);
    expect(await prisma.deviceToken.findMany({ select: { userId: true } })).toEqual([{ userId: b.id }]);
    await http().delete('/v1/notifications/devices').set(a.h).send({ token }).expect(204); // not a's token: untouched
    expect(await prisma.deviceToken.count()).toBe(1);
    await http().delete('/v1/notifications/devices').set(b.h).send({ token }).expect(204);
    expect(await prisma.deviceToken.count()).toBe(0);
  });

  it('tells every student when the daily quiz is added, once; only premium students can attempt it', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const free = await student('free');
    const paid = await student('paid', true);
    const t = await makeTest(prisma, { n: 3, title: 'Daily 10', kind: 'mock' });
    const today = istDateString(clock.now());
    await http().put(`/v1/admin/daily-quiz/${today}`).set(admin.headers).send({ testId: t.testId }).expect(200);
    await new Promise((r) => setTimeout(r, 300));
    await jobs.runOnce(); // the safety-net job must not send it twice
    expect(await inbox(free.id, 'daily_quiz')).toBe(1);
    expect(await inbox(paid.id, 'daily_quiz')).toBe(1);
    expect(await inbox(free.id, 'daily_quiz')).toBe(1);
    // free: sees the quiz, but it is locked and cannot be started
    expect((await http().get('/v1/daily-quiz').set(free.h).expect(200)).body).toMatchObject({ available: true, locked: true });
    expect((await http().post(`/v1/tests/${t.testId}/attempts`).set(free.h).expect(403)).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await http().get('/v1/daily-quiz').set(paid.h).expect(200)).body.locked).toBe(false);
    await http().post(`/v1/tests/${t.testId}/attempts`).set(paid.h).expect(200);
  });

  it('announces a quiz scheduled for a later day when that day starts', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const s = await student('s');
    const t = await makeTest(prisma, { n: 3, title: 'Tomorrow', kind: 'mock' });
    await http().put('/v1/admin/daily-quiz/2026-12-15').set(admin.headers).send({ testId: t.testId }).expect(200);
    await jobs.runOnce();
    expect(await inbox(s.id, 'daily_quiz')).toBe(0);
    clock.set(new Date('2026-12-15T01:00:00Z'));
    await jobs.runOnce();
    expect(await inbox(s.id, 'daily_quiz')).toBe(1);
  });

  it('tells every student about a new announcement once, when it goes live; drafts and future ones wait', async () => {
    const a = await student('a');
    const b = await student('b');
    const base = { kind: 'update', titleEn: 'New batch [b]starts[/b]', titleHi: 'नया बैच शुरू', bodyEn: 'Join us on Monday.', bodyHi: 'सोमवार को जुड़ें।', pinned: true };
    await prisma.announcement.create({ data: { ...base, status: 'draft' } });
    const later = await prisma.announcement.create({ data: { ...base, status: 'published', publishAt: new Date('2026-12-14T06:00:00Z') } });
    await jobs.runOnce();
    expect(await inbox(a.id, 'announcement')).toBe(0);
    await prisma.announcement.create({ data: { ...base, status: 'published' } });
    await jobs.runOnce();
    await jobs.runOnce();
    expect(await inbox(a.id, 'announcement')).toBe(1);
    expect(await inbox(b.id, 'announcement')).toBe(1);
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: a.id, kind: 'announcement' } });
    expect(n.titleEn).toBe('New batch starts');
    expect(n.data).toMatchObject({ screen: 'announcements' });
    clock.set(new Date('2026-12-14T06:01:00Z'));
    await jobs.runOnce();
    expect(await inbox(a.id, 'announcement')).toBe(2);
    expect(later.id).toBeTruthy();
  });

  it('sends one 10 AM (IST) message to everyone, never twice a day, and none before 10', async () => {
    const a = await student('a');
    const b = await student('b');
    await jobs.runOnce(); // 08:30 IST
    expect(await inbox(a.id, 'morning_nudge')).toBe(0);
    clock.set(new Date('2026-12-14T04:31:00Z')); // 10:01 IST
    await jobs.runOnce();
    await jobs.runOnce();
    expect(await inbox(a.id, 'morning_nudge')).toBe(1);
    expect(await inbox(b.id, 'morning_nudge')).toBe(1);
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: a.id, kind: 'morning_nudge' } });
    expect(n.titleEn.length).toBeGreaterThan(3);
    expect(n.data).toMatchObject({ screen: 'planner' }); // Monday
    clock.set(new Date('2026-12-15T04:31:00Z')); // next day
    await jobs.runOnce();
    expect(await inbox(a.id, 'morning_nudge')).toBe(2);
  });

  it('admin sends a message to everyone, to premium or free students, or to one student, and sees the history', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const free = await student('free');
    const paid = await student('paid', true);
    const msg = { titleEn: 'Mock test Sunday', titleHi: 'रविवार को मॉक टेस्ट', bodyEn: 'Join the mock at 10 AM.', bodyHi: 'सुबह 10 बजे मॉक में जुड़ें।', screen: 'tests' };
    const send = (b: Record<string, unknown>) => http().post('/v1/admin/notifications/send').set(admin.headers).send({ ...msg, ...b });
    expect((await send({ audience: 'premium' }).expect(201)).body.recipients).toBe(1);
    expect(await inbox(paid.id, 'broadcast')).toBe(1);
    expect(await inbox(free.id, 'broadcast')).toBe(0);
    expect((await send({ audience: 'free' }).expect(201)).body.recipients).toBe(1);
    expect((await send({ audience: 'all' }).expect(201)).body.recipients).toBe(2);
    expect(await inbox(paid.id, 'broadcast')).toBe(2);
    const me = await prisma.user.findUniqueOrThrow({ where: { id: free.id } });
    expect((await send({ audience: 'user', email: me.email }).expect(201)).body.recipients).toBe(1);
    await send({ audience: 'user', email: 'nobody@example.com' }).expect(404);
    await send({ audience: 'user' }).expect(400);
    await send({ audience: 'all', titleEn: '' }).expect(400);
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: paid.id, kind: 'broadcast' } });
    expect(n).toMatchObject({ titleEn: 'Mock test Sunday', titleHi: 'रविवार को मॉक टेस्ट' });
    expect(n.data).toMatchObject({ screen: 'tests' });
    const list = (await http().get('/v1/admin/notifications').set(admin.headers).expect(200)).body;
    expect(list.items).toHaveLength(4);
    expect(list).toMatchObject({ pushConfigured: false, users: 2 });
    await http().get('/v1/admin/notifications').expect(401);
  });
});
