import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy, makeTest } from './fixtures';
import { bearer, createApp, login, resetDb } from './helpers';

describe('Test tab: hub, areas and ordering', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  beforeAll(async () => ({ app, prisma } = await createApp()));
  afterAll(() => app.close());
  beforeEach(async () => {
    await resetDb(prisma);
    await baseTaxonomy(prisma);
  });
  const http = () => request(app.getHttpServer());

  it('counts tests per box, lists topic sets of an area and orders papers by number', async () => {
    const h = bearer((await login(app, 'hub')).body.accessToken);
    const m2 = await makeTest(prisma, { n: 4, kind: 'mock', title: 'Mock 2' });
    const m1 = await makeTest(prisma, { n: 4, kind: 'mock', title: 'Mock 1' });
    await prisma.test.update({ where: { id: m2.testId }, data: { sort: 2 } });
    await prisma.test.update({ where: { id: m1.testId }, data: { sort: 1 } });
    const set1 = await makeTest(prisma, { n: 4, kind: 'topic', title: 'Set 1' });
    await makeTest(prisma, { n: 4, kind: 'topic', title: 'Set 2', access: 'paid' });
    await prisma.test.updateMany({ where: { kind: 'topic' }, data: { area: 'maths', topicCode: 'T1' } });
    await makeTest(prisma, { n: 4, kind: 'live', mode: 'live', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000) });
    await makeTest(prisma, { n: 4, kind: 'pyq', pyqYear: 2022 });

    const hub = (await http().get('/v1/tests/hub').set(h).expect(200)).body;
    expect(hub.full.gs).toMatchObject({ total: 2, free: 2, attempted: 0 });
    expect(hub.full.csat.total).toBe(0);
    expect(hub.subject.find((a: { area: string }) => a.area === 'maths')).toMatchObject({ topicSets: 2, free: 1 });
    expect(hub.live.open).toBe(1);
    expect(hub.special).toMatchObject({ total: 1, kinds: [{ kind: 'pyq', total: 1 }] });

    const full = (await http().get('/v1/tests?kind=mock&order=sort').set(h).expect(200)).body;
    expect(full.items.map((x: { titleEn: string }) => x.titleEn)).toEqual(['Mock 1', 'Mock 2']);
    const topics = (await http().get('/v1/tests/areas/maths/topics').set(h).expect(200)).body;
    expect(topics).toEqual([{ topicCode: 'T1', nameEn: 'Topic T1', nameHi: 'टॉपिक T1', subjectCode: 'S1', subjectEn: 'Subject', subjectHi: 'विषय', sets: 2, free: 1, attempted: 0 }]);
    const sets = (await http().get('/v1/tests?kind=topic&area=maths&topicCode=T1&order=sort').set(h).expect(200)).body;
    expect(sets.items).toHaveLength(2);
    const special = (await http().get('/v1/tests?kinds=pyq,sectional').set(h).expect(200)).body;
    expect(special.items).toHaveLength(1);

    // trying a test moves the counters
    const a = (await http().post(`/v1/tests/${set1.testId}/attempts`).set(h).set('x-client-id', 'tab').send({}).expect(200)).body;
    await http().post(`/v1/attempts/${a.attemptId}/submit`).set(h).send({ submitKey: 'k' }).expect(200);
    const after = (await http().get('/v1/tests/hub').set(h).expect(200)).body;
    expect(after.subject.find((x: { area: string }) => x.area === 'maths').attempted).toBe(1);
    expect((await http().get('/v1/tests/areas/maths/topics').set(h).expect(200)).body[0].attempted).toBe(1);
  });

  it('lists subjects of an area and finds subjects, chapters and tests by name', async () => {
    const h = bearer((await login(app, 'finder')).body.accessToken);
    const paper = await makeTest(prisma, { n: 4, kind: 'subject', title: 'Subject: Paper 01' });
    await makeTest(prisma, { n: 4, kind: 'topic', title: 'Topic: Test Set 01' });
    await prisma.test.update({ where: { id: paper.testId }, data: { area: 'maths', subjectCode: 'S1' } });
    await prisma.test.updateMany({ where: { kind: 'topic' }, data: { area: 'maths', topicCode: 'T1', subjectCode: 'S1' } });
    const subjects = (await http().get('/v1/tests/areas/maths/subjects').set(h).expect(200)).body;
    expect(subjects).toEqual([{ code: 'S1', nameEn: 'Subject', nameHi: 'विषय', papers: 1, sets: 1, topics: 1, free: 2, attempted: 0 }]);
    const found = (await http().get('/v1/tests/search?q=topic t1').set(h).expect(200)).body;
    expect(found.topics.map((x: { topicCode: string }) => x.topicCode)).toEqual(['T1']);
    expect((await http().get('/v1/tests/search?q=विषय').set(h).expect(200)).body.subjects[0]).toMatchObject({ code: 'S1', area: 'maths' });
    expect((await http().get('/v1/tests/search?q=x').set(h).expect(200)).body).toEqual({ subjects: [], topics: [] });
    const byTitle = (await http().get('/v1/tests?q=paper 01').set(h).expect(200)).body;
    expect(byTitle.items.map((x: { titleEn: string }) => x.titleEn)).toEqual(['Subject: Paper 01']);
  });
});
