// Builds the Test tab's subject-wise section from the question bank (idempotent):
//   1. tags every topic with its syllabus area (indian_gs | cg_gs | maths | reasoning | language) and every notes document with an area,
//   2. numbers the full-length mock tests (Test.sort) so papers list in order,
//   3. creates Topic-wise Test Sets (about 20 questions each, difficulties mixed) and Subject Test Papers (50 questions across the area).
//   node build-test-catalog.js [--exam-id 002] [--set-size 20] [--papers 20] [--paper-size 50] [--dry]
// Production: run inside the api image (see tools/mocks/README.md).
const { PrismaClient } = require('@prisma/client');
const { publishTestVersion } = require('./dist/modules/tests/test-publishing');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const SET = Number(arg('set-size', 20)), PAPERS = Number(arg('papers', 20)), PAPER_SIZE = Number(arg('paper-size', 50));
const DRY = process.argv.includes('--dry');

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const code = (p, n) => `${p}T${String(n).padStart(3, '0')}`;
// Paper 1 (General Studies): Chhattisgarh topics; everything else is Indian GS
const CG_P1 = [...range(37, 68), ...range(86, 97), 107, 110, 111, 112, 113, 116, 117, 118, 122].map((n) => code('P1', n));
// Paper 2 (CSAT)
const MATHS = range(14, 20).map((n) => code('P2', n));
const REASONING = [...range(9, 13), ...range(3, 8), ...range(32, 35)].map((n) => code('P2', n));
const LANGUAGE = [...range(21, 29), 36, 1, 2, 30, 31, 37].map((n) => code('P2', n));
function areaOfTopic(c) {
  if (CG_P1.includes(c)) return 'cg_gs';
  if (c.startsWith('P1')) return 'indian_gs';
  if (MATHS.includes(c)) return 'maths';
  if (REASONING.includes(c)) return 'reasoning';
  if (LANGUAGE.includes(c)) return 'language';
  return null;
}
// notes documents (Subject.code) -> area
const DOC_AREA = { INE: 'indian_gs', INH: 'indian_gs', CGM: 'cg_gs', CGH: 'cg_gs', GENENG: 'language', SAMHINDI: 'language', CGBHASHA: 'language', REASONEN: 'reasoning', REASONHI: 'reasoning', MAINS1EN: 'language', MAINS1HI: 'language', MAINS2EN: 'language', MAINS2HI: 'language', MAINS3EN: 'indian_gs', MAINS3HI: 'indian_gs', MAINS4EN: 'indian_gs', MAINS4HI: 'indian_gs', MAINS5EN: 'indian_gs', MAINS5HI: 'indian_gs', MAINS6EN: 'cg_gs', MAINS6HI: 'cg_gs', MAINS7EN: 'indian_gs', MAINS7HI: 'indian_gs' };

const AREA_NAMES = { indian_gs: ['Indian GS', 'भारत सामान्य अध्ययन'], cg_gs: ['CG GS', 'छत्तीसगढ़ सामान्य अध्ययन'], maths: ['Mathematics', 'गणित'], reasoning: ['Reasoning', 'तर्कशक्ति'], language: ['Language', 'भाषा'] };
const pad = (n) => String(n).padStart(2, '0');
const shuffle = (a) => { const x = [...a]; for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };

(async () => {
  const prisma = new PrismaClient();
  try {
    const exam = arg('exam-id') ? await prisma.exam.findUniqueOrThrow({ where: { id: arg('exam-id') } }) : (await prisma.exam.findFirst({ where: { shortEn: 'CGPSC' } })) ?? (await prisma.exam.findFirstOrThrow({ orderBy: { id: 'asc' } }));
    const topics = await prisma.topic.findMany({ select: { code: true, subjectCode: true, nameEn: true, nameHi: true, area: true } });
    let tagged = 0;
    for (const t of topics) {
      const a = areaOfTopic(t.code);
      if (a && t.area !== a) { if (!DRY) await prisma.topic.update({ where: { code: t.code }, data: { area: a } }); tagged++; }
    }
    let docs = 0;
    for (const [c, a] of Object.entries(DOC_AREA)) docs += (DRY ? 0 : (await prisma.subject.updateMany({ where: { code: c, area: null }, data: { area: a } })).count);
    const numbered = DRY ? 0 : await prisma.$executeRawUnsafe(`UPDATE "Test" SET sort = substring("titleEn" from '(\\d+)$')::int WHERE kind IN ('mock','csat') AND sort = 0 AND "titleEn" ~ '\\d+$' AND "ownerUserId" IS NULL`);
    console.log(`${tagged} topics tagged, ${docs} documents tagged, ${numbered} mock tests numbered`);

    const make = async ({ titleEn, titleHi, kind, area, topic, sort, access, ids }) => {
      if (await prisma.test.findFirst({ where: { examId: exam.id, kind, area, titleEn } })) return false;
      if (DRY) return true;
      await prisma.$transaction(async (tx) => {
        const test = await tx.test.create({ data: { examId: exam.id, titleEn, titleHi, kind, mode: 'static', access, area, sort, topicCode: topic?.code ?? null, subjectCode: topic?.subjectCode ?? null } });
        const v = await tx.testVersion.create({ data: { testId: test.id, version: 1, durationMin: Math.max(10, Math.round(ids.length * 1.2)), correctMarks: 2, negativeFraction: 1 / 3, countsTowardMerit: false, shuffleQuestions: true, sectionalTimers: false } });
        await tx.testVersionQuestion.createMany({ data: ids.map((questionId, position) => ({ versionId: v.id, position, questionId, questionVersion: 1 })) });
        await publishTestVersion(tx, v.id, { requireBothLanguages: false });
      }, { timeout: 120000 });
      return true;
    };

    const byArea = {};
    let sets = 0, papers = 0;
    for (const t of topics.filter((x) => areaOfTopic(x.code)).sort((a, b) => a.code.localeCompare(b.code))) {
      const area = areaOfTopic(t.code);
      const qs = await prisma.question.findMany({ where: { topicCode: t.code, status: 'published', type: 'single' }, select: { id: true, difficulty: true }, orderBy: { id: 'asc' } });
      (byArea[area] ||= []).push(...qs.map((q) => ({ ...q, topic: t.code })));
      if (qs.length < 5) continue;
      const n = Math.max(1, Math.round(qs.length / SET));
      // deal the questions round-robin by difficulty so every set has an easy/medium/hard mix
      const sorted = shuffle(qs).sort((a, b) => a.difficulty - b.difficulty);
      const buckets = Array.from({ length: n }, () => []);
      sorted.forEach((q, i) => buckets[i % n].push(q.id));
      for (const [i, ids] of buckets.entries()) {
        if (await make({ titleEn: `${t.nameEn}: Test Set ${pad(i + 1)}`, titleHi: `${t.nameHi}: टेस्ट सेट ${pad(i + 1)}`, kind: 'topic', area, topic: t, sort: i + 1, access: i === 0 ? 'free' : 'paid', ids: shuffle(ids) })) sets++;
      }
    }
    for (const [area, pool] of Object.entries(byArea)) {
      const [en, hi] = AREA_NAMES[area];
      // spread each paper over the whole area: deal topic by topic, round-robin
      const groups = new Map();
      for (const q of shuffle(pool)) (groups.get(q.topic) || groups.set(q.topic, []).get(q.topic)).push(q.id);
      const mixed = [];
      for (let more = true; more;) { more = false; for (const g of groups.values()) if (g.length) { mixed.push(g.shift()); more = true; } }
      const count = Math.min(PAPERS, Math.floor(mixed.length / PAPER_SIZE));
      for (let p = 0; p < count; p++) {
        const ids = mixed.filter((_, i) => i % count === p).slice(0, PAPER_SIZE);
        if (await make({ titleEn: `${en}: Subject Test ${pad(p + 1)}`, titleHi: `${hi}: विषय टेस्ट ${pad(p + 1)}`, kind: 'subject', area, topic: null, sort: p + 1, access: p === 0 ? 'free' : 'paid', ids: shuffle(ids) })) papers++;
      }
    }
    console.log(`${sets} topic-wise test sets and ${papers} subject test papers ${DRY ? 'would be ' : ''}created`);
  } finally { await prisma.$disconnect(); }
})().catch((e) => { console.error(e); process.exit(1); });
