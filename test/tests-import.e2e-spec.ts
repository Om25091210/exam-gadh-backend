import { INestApplication } from '@nestjs/common';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb, signedInAdmin } from './helpers';

const HEAD = ['Topic (English)', 'Subtopic (English)', 'Difficulty Level', 'Question (English)', 'Option 1 (English)', 'Option 2 (English)', 'Option 3 (English)', 'Option 4 (English)', 'Correct Option (English)', 'Explanation (English)', 'Topic (Hindi)', 'Subtopic (Hindi)', 'Difficulty Level', 'Question (Hindi)', 'Option 1 (Hindi)', 'Option 2 (Hindi)', 'Option 3 (Hindi)', 'Option 4 (Hindi)', 'Correct Option (Hindi)', 'Explanation (Hindi)'];
const row = (n: number, ans = 2) => ['Indian Economy', 'Planning', 'Medium', `Question ${n}?`, `A${n}`, `B${n}`, `C${n}`, `D${n}`, ['A', 'B', 'C', 'D'].map((x) => `${x}${n}`)[ans - 1], 'Because.', 'भारतीय अर्थव्यवस्था', 'आयोजन', 'मध्यम', `प्रश्न ${n}?`, `क${n}`, `ख${n}`, `ग${n}`, `घ${n}`, ['क', 'ख', 'ग', 'घ'].map((x) => `${x}${n}`)[ans - 1], 'क्योंकि।'];

async function workbook(bad = false) {
  const wb = new ExcelJS.Workbook();
  const ix = wb.addWorksheet('Index');
  ix.addRow(['Test Code', 'Test Name', 'Paper', 'Questions', 'Prepare']);
  ix.addRow(['P1-FM-01', 'फुल लेंथ मॉक 1', 'P1', 3, 'x']);
  for (const [name, start] of [['P1-FM-01', 1], ['P1-ST-01', 10]] as const) {
    const ws = wb.addWorksheet(name);
    ws.addRow(HEAD);
    for (let i = 0; i < 3; i++) ws.addRow(row(start + i, (i % 4) + 1));
    if (bad && name === 'P1-ST-01') ws.addRow(['Indian Economy', '', 'Easy', 'Broken?', 'a', 'b', 'c', 'd', 'not an option', '', '', '', '', '', '', '', '', '', '', '']);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('test workbook import', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => { ({ app, prisma, clock } = await createApp()); });
  afterAll(() => app.close());
  beforeEach(async () => { clock.set(new Date()); await resetDb(prisma); await baseTaxonomy(prisma); });
  const http = () => request(app.getHttpServer());

  it('points the normal question import at the workbook importer instead of "Missing column(s)"', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const r = await http().post('/v1/admin/import/questions/preview').set(admin.headers).attach('file', await workbook(), 'book.xlsx').expect(400);
    expect(r.body.error.code).toBe('USE_TEST_WORKBOOK');
  });

  it('creates one published test per sheet, named after the file, open for a year, and respects the window', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const exam = await prisma.exam.findFirstOrThrow();
    const p = await http().post('/v1/admin/import/tests/preview').set(admin.headers).field('examId', exam.id).field('kind', 'sectional').attach('file', await workbook(), 'ExamGadh_CGPSC_Prelims_Bilingual_Columnwise.xlsx').expect(200);
    expect(p.body).toMatchObject({ sheets: 2, testsToCreate: 2, sheetsWithErrors: 0, questions: 6, titlePrefix: 'ExamGadh CGPSC Prelims Bilingual Columnwise' });
    expect(await prisma.test.count()).toBe(0); // a dry run writes nothing
    await http().post(`/v1/admin/import/jobs/${p.body.jobId}/commit`).set(admin.headers).send({}).expect(200);
    const tests = await prisma.test.findMany({ orderBy: { sort: 'asc' }, include: { versions: true } });
    expect(tests.map((t) => t.titleEn)).toEqual(['ExamGadh CGPSC Prelims Bilingual Columnwise · P1-FM-01', 'ExamGadh CGPSC Prelims Bilingual Columnwise · P1-ST-01']);
    expect(tests[0].titleHi).toContain('फुल लेंथ मॉक 1');
    expect(tests[0]).toMatchObject({ kind: 'sectional', mode: 'static', examId: exam.id });
    expect(tests[0].publishedVersionId).toBeTruthy();
    const v = tests[0].versions[0];
    expect(v.questionCount).toBe(3);
    const days = (v.endsAt!.getTime() - v.startsAt!.getTime()) / 86_400_000;
    expect(days).toBeGreaterThanOrEqual(364);
    expect(days).toBeLessThanOrEqual(366);
    expect((await prisma.question.findMany({ where: { examId: exam.id } })).length).toBe(6);
    const job = (await http().get(`/v1/admin/import/jobs/${p.body.jobId}`).set(admin.headers).expect(200)).body;
    expect(job).toMatchObject({ status: 'committed', progress: { created: 2, skipped: 0 } });

    // running it again changes nothing
    const again = await http().post('/v1/admin/import/tests/preview').set(admin.headers).field('examId', exam.id).attach('file', await workbook(), 'ExamGadh_CGPSC_Prelims_Bilingual_Columnwise.xlsx').expect(200);
    expect(again.body.testsToCreate).toBe(0);
    await http().post(`/v1/admin/import/jobs/${again.body.jobId}/commit`).set(admin.headers).send({}).expect(200);
    expect(await prisma.test.count()).toBe(2);

    // the window: a student can start it now, not after the year is over
    const s = await login(app, 'learner');
    await prisma.plan.create({ data: { id: 'pass', nameEn: 'p', nameHi: 'p', prices: { '3': 1 } } });
    await prisma.test.updateMany({ data: { access: 'free' } });
    await http().post(`/v1/tests/${tests[0].id}/attempts`).set(bearer(s.body.accessToken)).set('X-Client-Id', 'c1').send({}).expect(200);
    clock.set(new Date(Date.now() + 400 * 86_400_000));
    const late = await login(app, 'latecomer');
    const r = await http().post(`/v1/tests/${tests[1].id}/attempts`).set(bearer(late.body.accessToken)).set('X-Client-Id', 'c2').send({}).expect(409);
    expect(r.body.error.code).toBe('TEST_CLOSED');
  });

  it('refuses a sheet with a wrong answer unless the valid sheets are imported on purpose', async () => {
    const admin = await signedInAdmin(app, prisma, clock, 'ADMIN');
    const exam = await prisma.exam.findFirstOrThrow();
    const p = (await http().post('/v1/admin/import/tests/preview').set(admin.headers).field('examId', exam.id).attach('file', await workbook(true), 'b.xlsx').expect(200)).body;
    expect(p.sheetsWithErrors).toBe(1);
    expect(p.errors[0].message).toContain('P1-ST-01');
    await http().post(`/v1/admin/import/jobs/${p.jobId}/commit`).set(admin.headers).send({}).expect(409);
    await http().post(`/v1/admin/import/jobs/${p.jobId}/commit`).set(admin.headers).send({ skipInvalid: true }).expect(200);
    expect(await prisma.test.count()).toBe(1);
  });
});
