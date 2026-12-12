import request from 'supertest';
import { bearer, createApp, login, resetDb, TestApp } from './helpers';

describe('student notes: read and like', () => {
  let t: TestApp;
  beforeAll(async () => (t = await createApp()));
  afterAll(() => t.app.close());
  beforeEach(async () => {
    await resetDb(t.prisma);
    await t.prisma.subject.create({ data: { code: 'POL', nameEn: 'Polity', nameHi: 'राजव्यवस्था' } });
    const sections = [{ anchor: 'intro', en: { title: 'Intro', blocks: [{ t: 'p', x: 'The Constitution is the supreme law.' }] }, hi: { title: 'परिचय', blocks: [{ t: 'p', x: 'संविधान सर्वोच्च विधि है।' }] } }];
    await t.prisma.note.create({ data: { id: 'polity-basics', subjectCode: 'POL', titleEn: 'Polity basics', titleHi: 'राजव्यवस्था की मूल बातें', sections, published: true } });
    await t.prisma.note.create({ data: { id: 'draft-note', subjectCode: 'POL', titleEn: 'Draft', titleHi: 'मसौदा', sections, published: false } });
    await t.prisma.note.create({ data: { id: 'paid-note', subjectCode: 'POL', titleEn: 'Paid', titleHi: 'सशुल्क', access: 'paid', sections, published: true } });
  });
  const http = () => request(t.app.getHttpServer());
  const auth = async (sub: string) => bearer((await login(t.app, sub)).body.accessToken);

  it('lists only published notes; a paid note is marked locked and only previewed', async () => {
    const h = await auth('a');
    const list = (await http().get('/v1/notes').set(h).expect(200)).body as Array<{ id: string; locked: boolean; likes: number; liked: boolean; sectionCount: number; readMinutes: number; sections?: unknown }>;
    expect(list.map((n) => n.id).sort()).toEqual(['paid-note', 'polity-basics']);
    expect(list.find((n) => n.id === 'paid-note')!.locked).toBe(true);
    expect(list[0].sections).toBeUndefined();
    expect(list.find((n) => n.id === 'polity-basics')).toMatchObject({ sectionCount: 1, readMinutes: 1, likes: 0, liked: false });
    const free = (await http().get('/v1/notes/polity-basics').set(h).expect(200)).body;
    expect(free.sections).toHaveLength(1);
    expect((await http().get('/v1/notes/paid-note').set(h).expect(200)).body.locked).toBe(true);
    await http().get('/v1/notes/draft-note').set(h).expect(404);
  });

  it('likes are per student, idempotent, and counted', async () => {
    const a = await auth('a');
    const b = await auth('b');
    expect((await http().put('/v1/notes/polity-basics/like').set(a).expect(200)).body).toEqual({ liked: true, likes: 1 });
    expect((await http().put('/v1/notes/polity-basics/like').set(a).expect(200)).body).toEqual({ liked: true, likes: 1 });
    expect((await http().put('/v1/notes/polity-basics/like').set(b).expect(200)).body.likes).toBe(2);
    const detail = (await http().get('/v1/notes/polity-basics').set(a).expect(200)).body;
    expect(detail).toMatchObject({ liked: true, likes: 2 });
    expect((await http().delete('/v1/notes/polity-basics/like').set(a).expect(200)).body).toEqual({ liked: false, likes: 1 });
    const mine = (await http().get('/v1/notes').set(a).expect(200)).body.find((n: { id: string }) => n.id === 'polity-basics');
    expect(mine).toMatchObject({ liked: false, likes: 1 });
    await http().put('/v1/notes/draft-note/like').set(a).expect(404);
  });

  it('opens one document of another stage by its code (a Mains document opened from the Mains tab)', async () => {
    const h = await auth('a');
    await t.prisma.exam.create({ data: { id: 'cgpsc', nameEn: 'CGPSC', nameHi: 'सीजीपीएससी', shortEn: 'CGPSC', shortHi: 'सीजीपीएससी' } });
    await t.prisma.subject.update({ where: { code: 'POL' }, data: { examId: 'cgpsc', stage: 'prelims', area: 'indian_gs' } });
    await t.prisma.subject.create({ data: { code: 'MAINDOC', nameEn: 'Mains doc', nameHi: 'मुख्य', examId: 'cgpsc', stage: 'mains', area: 'mains_p3' } });
    await t.prisma.note.create({ data: { id: 'main-1', subjectCode: 'MAINDOC', titleEn: 'M1', titleHi: 'म1', sections: [], published: true } });
    const noCode = (await http().get('/v1/library/notes').query({ lang: 'en' }).set(h).expect(200)).body;
    expect(noCode.subjects.map((x: { code: string }) => x.code)).not.toContain('MAINDOC');
    const byCode = (await http().get('/v1/library/notes').query({ lang: 'en', code: 'MAINDOC' }).set(h).expect(200)).body;
    expect(byCode.subjects.map((x: { code: string }) => x.code)).toEqual(['MAINDOC']);
    expect(byCode.subjects[0].topics).toHaveLength(1);
  });

  it('requires sign-in', async () => {
    await http().get('/v1/notes').expect(401);
  });

  it('searches notes by title, subject and text; interview notes live in their own list', async () => {
    const h = await auth('a');
    await t.prisma.subject.create({ data: { code: 'INTERVIEWEN', nameEn: 'Interview guide', nameHi: 'साक्षात्कार', category: 'interview', lang: 'en' } });
    await t.prisma.note.create({ data: { id: 'iv1', subjectCode: 'INTERVIEWEN', titleEn: 'Introduce yourself', titleHi: 'अपना परिचय', sections: [], published: true } });
    const byTitle = (await http().get('/v1/library/notes/search').query({ q: 'basics' }).set(h).expect(200)).body.items;
    expect(byTitle.map((i: { id: string }) => i.id)).toEqual(['polity-basics']);
    expect(byTitle[0].inTitle).toBe(true);
    const bySubject = (await http().get('/v1/library/notes/search').query({ q: 'राजव्यवस्था' }).set(h).expect(200)).body.items;
    expect(bySubject.length).toBeGreaterThanOrEqual(2);
    const byText = (await http().get('/v1/library/notes/search').query({ q: 'supreme law' }).set(h).expect(200)).body.items;
    expect(byText.some((i: { id: string; inTitle: boolean }) => i.id === 'polity-basics' && !i.inTitle)).toBe(true);
    expect((await http().get('/v1/library/notes/search').query({ q: 'Introduce' }).set(h).expect(200)).body.items[0].category).toBe('interview');
    await http().get('/v1/library/notes/search').query({ q: 'a' }).set(h).expect(400);
    const lib = (await http().get('/v1/library/notes').query({ lang: 'en' }).set(h).expect(200)).body;
    expect(lib.subjects.map((x: { code: string }) => x.code)).not.toContain('INTERVIEWEN');
    const iv = (await http().get('/v1/library/interview').query({ lang: 'en' }).set(h).expect(200)).body;
    expect(iv.subjects.map((x: { code: string }) => x.code)).toEqual(['INTERVIEWEN']);
    expect((await http().get('/v1/library/interview').query({ lang: 'hi' }).set(h).expect(200)).body.subjects).toEqual([]);
  });
});
