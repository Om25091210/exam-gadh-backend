// Loads the Test tab's subject-wise content from tools/tests/xlsx_to_catalog.py output (idempotent, safe to re-run):
//   subjects + chapters (topics), every question once (deduplicated on content hash), Topic-wise Test Sets (20 q) and Subject Test Papers (50 q),
//   archives the earlier auto-generated sets/papers, and renames the full-length mocks to "Complete GS Test" / "Complete Aptitude & Language Test".
//   node import-test-catalog.js --file catalog.json.gz | --s3 s3://bucket/key.json.gz  --exam-id 002  [--dry]
// Production: run inside the api image (see tools/mocks/README.md).
const fs = require('fs');
const zlib = require('zlib');
const { randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { mapRow } = require('./dist/modules/import-export/question-sheet');
const { publishTestVersion } = require('./dist/modules/tests/test-publishing');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const DRY = process.argv.includes('--dry');
const pad = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function load() {
  let buf;
  if (arg('s3')) {
    const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
    const [, , bucket, ...rest] = arg('s3').split('/');
    const r = await new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' }).send(new GetObjectCommand({ Bucket: bucket, Key: rest.join('/') }));
    buf = Buffer.from(await r.Body.transformToByteArray());
  } else buf = fs.readFileSync(arg('file'));
  return JSON.parse((buf[0] === 0x1f ? zlib.gunzipSync(buf) : buf).toString('utf8'));
}

(async () => {
  const data = await load();
  const prisma = new PrismaClient();
  try {
    const exam = await prisma.exam.findUniqueOrThrow({ where: { id: arg('exam-id', '002') } });
    const area = new Map(data.subjects.map((s) => [s.code, s.area]));

    // 1. taxonomy
    for (const [i, s] of data.subjects.entries()) {
      const d = { nameEn: s.en, nameHi: s.hi, area: s.area, sort: 300 + i };
      if (!DRY) await prisma.subject.upsert({ where: { code: s.code }, create: { code: s.code, ...d }, update: d });
    }
    for (const [i, t] of data.topics.entries()) {
      const d = { subjectCode: t.subject, nameEn: t.en, nameHi: t.hi, area: area.get(t.subject), sort: i };
      if (!DRY) await prisma.topic.upsert({ where: { code: t.code }, create: { code: t.code, ...d }, update: d });
    }

    // 2. questions, stored once each
    const prepared = data.questions.map((q, i) => {
      const raw = { type: 'single', topic: q.t, subtopic: '', difficulty: q.d, answer: q.a, source: 'original' };
      ['en', 'hi'].forEach((l) => { const [stem, a, b, c, d, exp] = q[l]; Object.assign(raw, { [`${l}_stem`]: stem, [`${l}_option_a`]: a, [`${l}_option_b`]: b, [`${l}_option_c`]: c, [`${l}_option_d`]: d, [`${l}_explanation`]: exp }); });
      const m = mapRow(raw, i + 2);
      if (!m.prepared) throw new Error(`question ${i}: ${m.issues.map((x) => `${x.field}: ${x.message}`).join('; ')}`);
      return m.prepared.data;
    });
    const have = new Map();
    for (const part of chunk([...new Set(prepared.map((d) => d.contentHash))], 5000)) {
      for (const q of await prisma.question.findMany({ where: { contentHash: { in: part } }, select: { id: true, contentHash: true } })) have.set(q.contentHash, q.id);
    }
    const idOf = [], fresh = [];
    for (const d of prepared) {
      let id = have.get(d.contentHash);
      if (!id) { id = randomUUID(); have.set(d.contentHash, id); fresh.push({ id, d }); }
      idOf.push(id);
    }
    console.log(`${prepared.length} questions: ${fresh.length} new, ${prepared.length - fresh.length} already in the bank`);
    if (!DRY) for (const part of chunk(fresh, 1000)) {
      await prisma.$transaction([
        prisma.question.createMany({ data: part.map(({ id, d }) => ({ ...d, id, body: d.body, status: 'published' })) }),
        prisma.questionVersion.createMany({ data: part.map(({ id, d }) => ({ questionId: id, version: 1, body: d.body, answer: d.answer })) }),
      ], { timeout: 120000 });
    }

    // 3. tests
    const make = async ({ titleEn, titleHi, kind, ar, topicCode, subjectCode, sort, access, qs }) => {
      const where = { examId: exam.id, kind, archived: false, sort, ...(kind === 'topic' ? { topicCode } : { subjectCode }) };
      if (await prisma.test.findFirst({ where })) return false;
      if (DRY) return true;
      const ids = [...new Set(qs.map((i) => idOf[i]))];
      await prisma.$transaction(async (tx) => {
        const test = await tx.test.create({ data: { examId: exam.id, titleEn, titleHi, kind, mode: 'static', access, area: ar, sort, topicCode: topicCode ?? null, subjectCode } });
        const v = await tx.testVersion.create({ data: { testId: test.id, version: 1, durationMin: Math.max(10, Math.round(ids.length * 1.2)), correctMarks: 2, negativeFraction: 1 / 3, countsTowardMerit: false, shuffleQuestions: true, sectionalTimers: false } });
        await tx.testVersionQuestion.createMany({ data: ids.map((questionId, position) => ({ versionId: v.id, position, questionId, questionVersion: 1 })) });
        await publishTestVersion(tx, v.id, { requireBothLanguages: false });
      }, { timeout: 120000 });
      return true;
    };
    const topicBy = new Map(data.topics.map((t) => [t.code, t]));
    const subjBy = new Map(data.subjects.map((s) => [s.code, s]));
    let sets = 0, papers = 0;
    for (const tp of data.topicPapers) {
      const t = topicBy.get(tp.topic);
      for (const s of tp.sets) if (await make({ titleEn: `${t.en}: Test Set ${pad(s.n)}`, titleHi: `${t.hi}: टेस्ट सेट ${pad(s.n)}`, kind: 'topic', ar: area.get(t.subject), topicCode: t.code, subjectCode: t.subject, sort: s.n, access: s.n === 1 ? 'free' : 'paid', qs: s.q })) sets++;
    }
    for (const sp of data.subjectPapers) {
      const s = subjBy.get(sp.subject);
      for (const p of sp.papers) if (await make({ titleEn: `${s.en}: Paper ${pad(p.n)}`, titleHi: `${s.hi}: पेपर ${pad(p.n)}`, kind: 'subject', ar: s.area, topicCode: null, subjectCode: s.code, sort: p.n, access: p.n === 1 ? 'free' : 'paid', qs: p.q })) papers++;
    }
    console.log(`${sets} topic-wise test sets and ${papers} subject test papers ${DRY ? 'would be ' : ''}created`);

    // 4. tidy: archive the earlier auto-generated sets/papers, name the full-length papers
    if (!DRY) {
      const keep = data.topics.map((t) => t.code);
      const arch = await prisma.$executeRawUnsafe(`UPDATE "Test" SET archived = true WHERE archived = false AND "ownerUserId" IS NULL AND kind IN ('topic','subject') AND ("titleEn" ~ ': Test Set \\d+$' OR "titleEn" ~ ': Subject Test \\d+$') AND ("topicCode" IS NULL OR "topicCode" <> ALL($1::text[])) AND ("subjectCode" IS NULL OR "subjectCode" NOT IN (${data.subjects.map((s) => `'${s.code}'`).join(',')}))`, keep);
      const gs = await prisma.$executeRawUnsafe(`UPDATE "Test" SET "titleEn" = 'Complete GS Test ' || substring("titleEn" from '(\\d+)$'), "titleHi" = 'संपूर्ण सामान्य अध्ययन टेस्ट ' || substring("titleEn" from '(\\d+)$') WHERE kind = 'mock' AND "ownerUserId" IS NULL AND "titleEn" ~ 'Full Mock Test \\d+$'`);
      const csat = await prisma.$executeRawUnsafe(`UPDATE "Test" SET "titleEn" = 'Complete Aptitude & Language Test ' || substring("titleEn" from '(\\d+)$'), "titleHi" = 'संपूर्ण अभिक्षमता एवं भाषा टेस्ट ' || substring("titleEn" from '(\\d+)$') WHERE kind = 'csat' AND "ownerUserId" IS NULL AND "titleEn" ~ 'Full Mock Test \\d+$'`);
      console.log(`${arch} earlier auto-generated tests archived; ${gs} GS and ${csat} aptitude full-length papers renamed`);
    }
  } finally { await prisma.$disconnect(); }
})().catch((e) => { console.error(e); process.exit(1); });
