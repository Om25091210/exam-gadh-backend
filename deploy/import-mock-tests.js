// Loads full-length mock tests from tools/mocks/xlsx_to_mocks.py output (idempotent: a test that already exists is skipped).
//   node import-mock-tests.js --file mocks.json | --s3 s3://bucket/key.json  [--free 1] [--limit N]
// Production: run inside the api image (see tools/mocks/README.md).
const fs = require('fs');
const { randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { mapRow } = require('./dist/modules/import-export/question-sheet');
const { publishTestVersion } = require('./dist/modules/tests/test-publishing');
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };

const PAPERS = {
  cgpsc_pre_gs: { code: 'P1GS', kind: 'mock', sort: 201, en: 'CGPSC Prelims Paper 1 (General Studies)', hi: 'सीजीपीएससी प्रारंभिक पेपर 1 (सामान्य अध्ययन)', subjectEn: 'Prelims Paper 1: General Studies', subjectHi: 'प्रारंभिक पेपर 1: सामान्य अध्ययन' },
  cgpsc_pre_csat: { code: 'P2CSAT', kind: 'csat', sort: 202, en: 'CGPSC Prelims Paper 2 (CSAT)', hi: 'सीजीपीएससी प्रारंभिक पेपर 2 (सीसैट)', subjectEn: 'Prelims Paper 2: Aptitude (CSAT)', subjectHi: 'प्रारंभिक पेपर 2: योग्यता परीक्षण (सीसैट)' },
};
async function load() {
  if (arg('s3')) {
    const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
    const [, , bucket, ...rest] = arg('s3').split('/');
    const r = await new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' }).send(new GetObjectCommand({ Bucket: bucket, Key: rest.join('/') }));
    return JSON.parse(await r.Body.transformToString());
  }
  return JSON.parse(fs.readFileSync(arg('file'), 'utf8'));
}
const pad = (n) => String(n).padStart(3, '0');

(async () => {
  const data = await load();
  const P = PAPERS[data.paper];
  if (!P) throw new Error(`unknown paper ${data.paper}`);
  const freeCount = Number(arg('free') ?? 1);
  const limit = Number(arg('limit') ?? 1e9);
  const prisma = new PrismaClient();
  try {
    // the exam is found by id (--exam-id) or by its short name CGPSC; the paper is created from the standard CGPSC prelims pattern when missing
    const exam = arg('exam-id') ? await prisma.exam.findUniqueOrThrow({ where: { id: arg('exam-id') } }) : (await prisma.exam.findFirst({ where: { shortEn: 'CGPSC' } })) ?? (await prisma.exam.findUniqueOrThrow({ where: { id: 'cgpsc' } }));
    const csat = data.paper === 'cgpsc_pre_csat';
    const paper = await prisma.examPaper.upsert({
      where: { id: data.paper },
      update: {},
      create: { id: data.paper, examId: exam.id, code: csat ? 'PRE_CSAT' : 'PRE_GS', nameEn: csat ? 'Prelims Paper II: Aptitude Test (CSAT)' : 'Prelims Paper I: General Studies', nameHi: csat ? 'प्रारंभिक प्रश्नपत्र II: योग्यता परीक्षण (CSAT)' : 'प्रारंभिक प्रश्नपत्र I: सामान्य अध्ययन', questionCount: 100, totalMarks: 200, durationMin: 120, qualifyingPct: csat ? 33 : null, qualifyingPctReserved: csat ? 23 : null, countsTowardMerit: !csat, correctMarks: 2, negativeFraction: 1 / 3, sort: csat ? 1 : 0 },
    });
    // taxonomy: one subject per paper, a topic and subtopic for every name used in the sheets
    await prisma.subject.upsert({ where: { code: P.code }, create: { code: P.code, nameEn: P.subjectEn, nameHi: P.subjectHi, sort: P.sort }, update: { nameEn: P.subjectEn, nameHi: P.subjectHi } });
    for (const [i, t] of data.topics.entries()) await prisma.topic.upsert({ where: { code: t.code }, create: { code: t.code, subjectCode: P.code, nameEn: t.en, nameHi: t.hi, sort: i }, update: { nameEn: t.en, nameHi: t.hi } });
    await prisma.subtopic.createMany({ data: data.subtopics.map((s, i) => ({ code: s.code, topicCode: s.topic, nameEn: s.en, nameHi: s.hi, sort: i })), skipDuplicates: true });

    let series = await prisma.testSeries.findFirst({ where: { examId: paper.examId, titleEn: `${P.en}: 100 Full Mock Tests` } });
    if (!series) series = await prisma.testSeries.create({ data: { examId: paper.examId, titleEn: `${P.en}: 100 Full Mock Tests`, titleHi: `${P.hi}: 100 पूर्ण मॉक टेस्ट`, descEn: '100 full-length papers of 100 questions each, in Hindi and English, with explanations.', descHi: '100 पूर्ण प्रश्न-पत्र, प्रत्येक में 100 प्रश्न, हिन्दी और अंग्रेज़ी में, व्याख्या सहित।', access: 'paid', status: 'published', sort: P.sort } });

    let made = 0, skipped = 0, newQuestions = 0;
    for (const t of data.tests.slice(0, limit)) {
      const titleEn = `${P.en}: Full Mock Test ${pad(t.n)}`;
      if (await prisma.test.findFirst({ where: { paperId: data.paper, titleEn } })) { skipped++; continue; }
      const prepared = [];
      for (const [i, r] of t.rows.entries()) {
        const raw = { type: 'single', topic: r.topic, subtopic: r.subtopic || '', difficulty: r.difficulty, answer: r.answer, source: 'original' };
        for (const l of ['en', 'hi']) Object.assign(raw, { [`${l}_stem`]: r[l].stem, [`${l}_option_a`]: r[l].a, [`${l}_option_b`]: r[l].b, [`${l}_option_c`]: r[l].c, [`${l}_option_d`]: r[l].d, [`${l}_explanation`]: r[l].exp });
        const m = mapRow(raw, i + 2);
        if (!m.prepared) throw new Error(`Test ${t.n} row ${i + 2}: ${m.issues.map((x) => `${x.field}: ${x.message}`).join('; ')}`);
        prepared.push(m.prepared.data);
      }
      const hashes = [...new Set(prepared.map((d) => d.contentHash))];
      const have = new Map((await prisma.question.findMany({ where: { contentHash: { in: hashes } }, select: { id: true, contentHash: true } })).map((q) => [q.contentHash, q.id]));
      const ids = [], fresh = [];
      for (const d of prepared) {
        let id = have.get(d.contentHash);
        if (!id) { id = randomUUID(); have.set(d.contentHash, id); fresh.push({ id, d }); }
        if (!ids.includes(id)) ids.push(id);
      }
      await prisma.$transaction(async (tx) => {
        if (fresh.length) {
          await tx.question.createMany({ data: fresh.map(({ id, d }) => ({ ...d, id, body: d.body, status: 'published' })) });
          await tx.questionVersion.createMany({ data: fresh.map(({ id, d }) => ({ questionId: id, version: 1, body: d.body, answer: d.answer })) });
        }
        const test = await tx.test.create({ data: { examId: paper.examId, paperId: paper.id, titleEn, titleHi: `${P.hi}: पूर्ण मॉक टेस्ट ${pad(t.n)}`, kind: P.kind, mode: 'static', access: t.n <= freeCount ? 'free' : 'paid' } });
        const v = await tx.testVersion.create({ data: { testId: test.id, version: 1, durationMin: paper.durationMin, correctMarks: paper.correctMarks, negativeFraction: paper.negativeFraction, qualifyingPct: paper.qualifyingPct, qualifyingPctReserved: paper.qualifyingPctReserved, countsTowardMerit: paper.countsTowardMerit, shuffleQuestions: true, sectionalTimers: false } });
        await tx.testVersionQuestion.createMany({ data: ids.map((questionId, position) => ({ versionId: v.id, position, questionId, questionVersion: 1 })) });
        await publishTestVersion(tx, v.id, { requireBothLanguages: false });
        await tx.testSeriesItem.create({ data: { seriesId: series.id, testId: test.id, position: t.n } });
      }, { timeout: 120000 });
      made++; newQuestions += fresh.length;
      if (made % 10 === 0) console.log(`... ${made} tests`);
    }
    console.log(`${data.paper}: ${made} tests created, ${skipped} already there, ${newQuestions} new questions`);
  } finally { await prisma.$disconnect(); }
})().catch((e) => { console.error(e); process.exit(1); });
