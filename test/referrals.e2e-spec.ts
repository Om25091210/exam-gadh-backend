import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb } from './helpers';

describe('invite a friend', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); });
  afterAll(() => app.close());
  beforeEach(async () => {
    clock.set(new Date()); // /v1/entitlements compares with the real time
    await resetDb(prisma);
    await baseTaxonomy(prisma);
    await prisma.plan.create({ data: { id: 'pass_prelims', nameEn: 'P', nameHi: 'P', prices: { '3': 399 } } });
  });
  const http = () => request(app.getHttpServer());
  const as = async (sub: string) => bearer((await login(app, sub)).body.accessToken);

  it('gives both students free days once, never for their own code, and notifies the referrer', async () => {
    const a = await as('ref-a');
    const b = await as('ref-b');
    const me = (await http().get('/v1/referrals/me').set(a).expect(200)).body;
    expect(me.code).toMatch(/^[A-Z2-9]{7}$/);
    expect((await http().get('/v1/referrals/me').set(a).expect(200)).body.code).toBe(me.code); // stable
    await http().post('/v1/referrals/redeem').set(a).send({ code: me.code }).expect(400); // own code
    await http().post('/v1/referrals/redeem').set(b).send({ code: 'NOSUCHCODE' }).expect(404);
    await http().post('/v1/referrals/redeem').set(b).send({ code: me.code.toLowerCase() }).expect(200);
    await http().post('/v1/referrals/redeem').set(b).send({ code: me.code }).expect(409); // once per student
    expect(await prisma.entitlement.count({ where: { source: 'referral' } })).toBe(2);
    expect((await http().get('/v1/entitlements').set(b).expect(200)).body).toHaveLength(1);
    const after = (await http().get('/v1/referrals/me').set(a).expect(200)).body;
    expect(after).toMatchObject({ friends: 1, daysEarned: 7 });
    const notes = (await http().get('/v1/notifications').set(a).expect(200)).body.items.filter((n: { kind: string }) => n.kind === 'referral_reward');
    expect(notes).toHaveLength(1);
  });

  it('refuses codes after the first 14 days and stops rewarding the referrer at the cap', async () => {
    const a = await as('cap-a');
    const code = (await http().get('/v1/referrals/me').set(a).expect(200)).body.code;
    await prisma.setting.upsert({ where: { key: 'referral.maxRewards' }, create: { key: 'referral.maxRewards', value: 1 }, update: { value: 1 } });
    clock.set(new Date(Date.now() + 10 * 60_000)); // past the settings cache
    const b = await as('cap-b');
    const c = await as('cap-c');
    await http().post('/v1/referrals/redeem').set(b).send({ code }).expect(200);
    await http().post('/v1/referrals/redeem').set(c).send({ code }).expect(200); // welcome days still granted...
    expect(await prisma.entitlement.count({ where: { source: 'referral' } })).toBe(3); // ...but the referrer was rewarded only once (2 + 1)
    const old = await as('cap-old');
    await prisma.user.updateMany({ where: { email: { contains: 'cap-old' } }, data: { createdAt: new Date('2026-01-01') } });
    await http().post('/v1/referrals/redeem').set(old).send({ code }).expect(400);
  });
});
