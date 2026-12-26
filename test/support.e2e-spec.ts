import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb, signedInAdmin } from './helpers';

describe('help center tickets', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); });
  afterAll(() => app.close());
  beforeEach(async () => { clock.set(new Date('2026-12-14T03:00:00Z')); await resetDb(prisma); await baseTaxonomy(prisma); });
  const http = () => request(app.getHttpServer());
  const body = { category: 'payment', subject: 'Money deducted', message: 'I paid for the plan but it is not active yet.' };

  it('a student raises a ticket, staff see it highlighted once overdue, reply notifies and resolves', async () => {
    const r = await login(app, 'a');
    const h = bearer(r.body.accessToken);
    await http().post('/v1/support/tickets').send(body).expect(401);
    await http().post('/v1/support/tickets').set(h).send({ ...body, message: 'short' }).expect(400);
    const t = (await http().post('/v1/support/tickets').set(h).send(body).expect(201)).body;
    expect(t.status).toBe('open');
    expect((await http().get('/v1/support/tickets').set(h).expect(200)).body.items).toHaveLength(1);

    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    let list = (await http().get('/v1/admin/support?status=active').set(admin.headers).expect(200)).body;
    expect(list.unresolved).toBe(1);
    expect(list.items[0].overdue).toBe(false);
    await prisma.supportTicket.update({ where: { id: t.id }, data: { createdAt: new Date(clock.now().getTime() - 26 * 3_600_000) } }); // waiting more than a day
    list = (await http().get('/v1/admin/support?status=active').set(admin.headers).expect(200)).body;
    expect(list.items[0].overdue).toBe(true);
    expect(list.overdue).toBe(1);

    await http().post(`/v1/admin/support/${t.id}/reply`).set(admin.headers).send({ reply: 'Fixed, please check Me > Plans.' }).expect(201);
    const mine = (await http().get(`/v1/support/tickets/${t.id}`).set(h).expect(200)).body;
    expect(mine.status).toBe('resolved');
    expect(mine.reply).toContain('Fixed');
    const notes = (await http().get('/v1/notifications').set(h).expect(200)).body.items.filter((n: { kind: string }) => n.kind === 'ticket_reply');
    expect(notes).toHaveLength(1);
    expect((await http().get('/v1/admin/support?status=active').set(admin.headers).expect(200)).body.unresolved).toBe(0);
  });

  it('a student cannot read another student\'s ticket and is limited to 5 open ones', async () => {
    const a = bearer((await login(app, 'a')).body.accessToken);
    const b = bearer((await login(app, 'b')).body.accessToken);
    const t = (await http().post('/v1/support/tickets').set(a).send(body).expect(201)).body;
    await http().get(`/v1/support/tickets/${t.id}`).set(b).expect(404);
    for (let i = 0; i < 4; i++) await http().post('/v1/support/tickets').set(a).send(body).expect(201);
    await http().post('/v1/support/tickets').set(a).send(body).expect(429);
  });
});
