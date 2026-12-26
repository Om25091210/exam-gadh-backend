import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy, makeTest } from './fixtures';
import { NotificationJobs } from '../src/modules/notifications/notification-jobs';
import { bearer, createApp, FakeClock, login, resetDb, rzpSignature, signedInAdmin } from './helpers';

describe('exam scope, pay-per-test', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); });
  afterAll(() => app.close());
  beforeEach(async () => {
    clock.set(new Date('2026-12-14T03:00:00Z'));
    await resetDb(prisma);
    await baseTaxonomy(prisma);
    await prisma.exam.create({ data: { id: 'si', nameEn: 'SI', nameHi: 'एसआई', shortEn: 'SI', shortHi: 'एसआई', sort: 2 } });
  });
  const http = () => request(app.getHttpServer());
  async function student(sub: string, exam?: string) {
    const r = await login(app, sub);
    const h = bearer(r.body.accessToken);
    if (exam) await http().patch('/v1/me').set(h).send({ targetExam: exam }).expect(200);
    return { h, id: r.body.user.id as string };
  }

  it('current affairs follow the chosen exam; items for every exam always show', async () => {
    const s = await student('a', 'cgpsc');
    const base = { date: new Date('2026-12-10'), category: 'NAT', titleEn: 'x', titleHi: 'x', summaryEn: 'x', summaryHi: 'x', status: 'published' as const, tags: [] };
    await prisma.currentAffair.createMany({ data: [{ ...base, titleEn: 'CG item', examId: 'cgpsc' }, { ...base, titleEn: 'SI item', examId: 'si' }, { ...base, titleEn: 'Everyone', examId: null }] });
    const titles = async () => (await http().get('/v1/ca').set(s.h).expect(200)).body.items.map((i: { titleEn: string }) => i.titleEn).sort();
    expect(await titles()).toEqual(['CG item', 'Everyone']);
    await http().patch('/v1/me').set(s.h).send({ targetExam: 'si' }).expect(200);
    expect(await titles()).toEqual(['Everyone', 'SI item']);
    const f = (await http().get('/v1/ca/facets').set(s.h).expect(200)).body;
    expect(f.months[0].count).toBe(2);
  });

  it('notes never fall back to another exam\'s documents', async () => {
    const s = await student('a', 'si');
    await prisma.subject.update({ where: { code: 'cg_history' }, data: { examId: 'cgpsc' } }).catch(() => undefined);
    const lib = (await http().get('/v1/library/notes').set(s.h).expect(200)).body;
    expect((lib.exams ?? []).every((e: { id: string }) => e.id === 'si')).toBe(true);
    expect(lib.books?.length ?? lib.subjects?.length ?? 0).toBe(0);
  });

  it('a test with its own price is opened only by buying it; a premium plan does not unlock it', async () => {
    const s = await student('a', 'cgpsc');
    const t = await makeTest(prisma, { n: 3, title: 'Special', access: 'paid' });
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    await http().patch(`/v1/admin/tests/${t.testId}`).set(admin.headers).send({ priceRupees: 9 }).expect(200);
    expect((await prisma.test.findUniqueOrThrow({ where: { id: t.testId } })).pricePaise).toBe(900);
    const row = async () => (await http().get('/v1/tests').set(s.h).expect(200)).body.items.find((i: { id: string }) => i.id === t.testId);
    expect(await row()).toMatchObject({ locked: true, pricePaise: 900, purchased: false });
    expect((await http().post(`/v1/tests/${t.testId}/attempts`).set(s.h).send({}).expect(403)).body.error.code).toBe('PURCHASE_REQUIRED');
    // a premium plan is not enough
    await prisma.plan.create({ data: { id: 'p', nameEn: 'P', nameHi: 'P', prices: { '3': 399 } } });
    await prisma.entitlement.create({ data: { userId: s.id, planId: 'p', endsAt: new Date('2027-06-01'), source: 'admin' } });
    expect((await row()).locked).toBe(true);
    // buy it
    const o = (await http().post('/v1/billing/test-orders').set(s.h).send({ testId: t.testId }).expect(201)).body;
    expect(o.amountPaise).toBe(900);
    const body = { razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: 'pay_t1', razorpay_signature: rzpSignature('rzp_test_secret_value', `${o.razorpayOrderId}|pay_t1`) };
    await http().post('/v1/billing/verify').set(s.h).send(body).expect(200);
    await http().post('/v1/billing/verify').set(s.h).send(body).expect(200); // idempotent
    expect(await prisma.testPurchase.count()).toBe(1);
    expect(await row()).toMatchObject({ locked: false, purchased: true });
    await http().post(`/v1/tests/${t.testId}/attempts`).set(s.h).send({}).expect(200);
    await http().post('/v1/billing/test-orders').set(s.h).send({ testId: t.testId }).expect(409);
    // someone else still cannot open it
    const other = await student('b', 'cgpsc');
    await http().post(`/v1/tests/${t.testId}/attempts`).set(other.h).send({}).expect(403);
    // a test with no price cannot be bought
    const free = await makeTest(prisma, { n: 3, title: 'Plain' });
    await http().post('/v1/billing/test-orders').set(other.h).send({ testId: free.testId }).expect(400);
  });

  it('a newly published special test is announced to the exam\'s students; a bulk publish is one message', async () => {
    const a = await student('a', 'cgpsc');
    const other = await student('b', 'si');
    const jobs = app.get(NotificationJobs);
    const t = await makeTest(prisma, { n: 3, title: 'Special PYQ', kind: 'pyq' });
    await prisma.testVersion.updateMany({ where: { testId: t.testId }, data: { status: 'published', publishedAt: clock.now() } });
    await prisma.test.update({ where: { id: t.testId }, data: { publishedVersionId: (await prisma.testVersion.findFirstOrThrow({ where: { testId: t.testId } })).id } });
    await jobs.runOnce();
    await jobs.runOnce(); // never twice
    const mine = (await http().get('/v1/notifications').set(a.h).expect(200)).body.items.filter((n: { kind: string }) => n.kind === 'test_new');
    expect(mine).toHaveLength(1);
    expect(mine[0].titleEn).toContain('Special PYQ');
    const theirs = (await http().get('/v1/notifications').set(other.h).expect(200)).body.items.filter((n: { kind: string }) => n.kind === 'test_new');
    expect(theirs).toHaveLength(0);
  });
});
