import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { bearer, createApp, login, resetDb } from './helpers';

describe('notes reader', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  beforeAll(async () => ({ app, prisma } = await createApp()));
  afterAll(() => app.close());
  const http = () => request(app.getHttpServer());
  const sec = (n: number) => ({ anchor: `s${n}`, en: { title: `Part ${n}`, blocks: [{ t: 'p', x: `Secret text ${n}` }, { t: 'img', k: 'img/abcdef0123456789.webp', a: '', w: 10, h: 10 }] } });

  beforeEach(async () => {
    await resetDb(prisma);
    await prisma.subject.create({ data: { code: 'S1', nameEn: 'History', nameHi: 'इतिहास', sort: 1 } });
    for (const [i, id] of ['a', 'b'].entries()) {
      await prisma.note.create({ data: { id, subjectCode: 'S1', titleEn: `Topic ${id}`, titleHi: `Topic ${id}`, access: 'paid', published: true, sort: i + 1, sections: [1, 2, 3, 4, 5, 6].map(sec) } });
    }
  });

  it('shows a free student the first 4 subtopics in full and only titles after that', async () => {
    const h = bearer((await login(app, 'free')).body.accessToken);
    const r = await http().get('/v1/notes/a').set(h).expect(200);
    expect(r.body.locked).toBe(true);
    expect(r.body.sections).toHaveLength(6);
    expect(r.body.sections.slice(0, 4).every((s: { locked: boolean }) => !s.locked)).toBe(true);
    expect(r.body.sections[4]).toMatchObject({ locked: true, en: { title: 'Part 5', blocks: [] } });
    expect(JSON.stringify(r.body)).not.toContain('Secret text 5');
    expect(JSON.stringify(r.body)).toContain('Secret text 4');
    expect(r.body.next).toMatchObject({ id: 'b' });
  });

  it('gives a paying student everything', async () => {
    const s = await login(app, 'payer');
    const user = await prisma.user.findFirstOrThrow();
    await prisma.plan.create({ data: { id: 'p', nameEn: 'P', nameHi: 'P', prices: { '3': 1 } } });
    await prisma.entitlement.create({ data: { userId: user.id, planId: 'p', endsAt: new Date(Date.now() + 864e5), source: 'coupon' } });
    const r = await http().get('/v1/notes/a').set(bearer(s.body.accessToken)).expect(200);
    expect(r.body.locked).toBe(false);
    expect(r.body.sections.every((x: { locked: boolean }) => !x.locked)).toBe(true);
  });

  it('lists the library with progress and records completion', async () => {
    const h = bearer((await login(app, 'reader')).body.accessToken);
    await http().put('/v1/notes/a/read').set(h).expect(200);
    const lib = await http().get('/v1/library/notes').set(h).expect(200);
    expect(lib.body.freeSections).toBe(4);
    expect(lib.body.subjects[0]).toMatchObject({ code: 'S1', completedCount: 1 });
    expect(lib.body.subjects[0].topics.map((t: { id: string; completed: boolean }) => [t.id, t.completed])).toEqual([['a', true], ['b', false]]);
    await http().delete('/v1/notes/a/read').set(h).expect(200);
    expect((await http().get('/v1/notes/a').set(h)).body.completed).toBe(false);
    await http().get('/v1/notes/nope').set(h).expect(404);
  });
});
