// Loads an exam stage's official syllabus (prisma/data/syllabus-*.json) as SyllabusUnit rows and the matching ExamPaper rows. Idempotent.
//   node import-syllabus.js --file syllabus.json | --s3 s3://bucket/key.json  [--dry]
// Production: run inside the api image.
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
async function load() {
  if (arg('s3')) {
    const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
    const [, , bucket, ...rest] = arg('s3').split('/');
    const r = await new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' }).send(new GetObjectCommand({ Bucket: bucket, Key: rest.join('/') }));
    return JSON.parse(await r.Body.transformToString());
  }
  return JSON.parse(fs.readFileSync(arg('file'), 'utf8'));
}
(async () => {
  const d = await load();
  const prisma = new PrismaClient();
  try {
    const rows = [];
    let sort = 0;
    for (const p of d.papers) for (const pt of p.parts) for (const u of pt.units) {
      rows.push({ examId: d.examId, stage: d.stage, paperCode: p.code, paperNo: p.no, paperEn: p.en, paperHi: p.hi, paperNoteEn: p.noteEn ?? '', paperNoteHi: p.noteHi ?? '', marks: p.marks ?? 0, minutes: p.minutes ?? 0, partNo: pt.no, partEn: pt.en, partHi: pt.hi, code: u.code, nameEn: u.en, nameHi: u.hi, detailEn: u.dEn ?? '', detailHi: u.dHi ?? '', studyMin: u.min ?? 90, sort: sort++ });
    }
    if (process.argv.includes('--dry')) { console.log(`${rows.length} units would be loaded`); return; }
    const exam = await prisma.exam.findUnique({ where: { id: d.examId } });
    if (!exam) throw new Error(`exam ${d.examId} not found`);
    for (const r of rows) await prisma.syllabusUnit.upsert({ where: { examId_code: { examId: r.examId, code: r.code } }, update: r, create: r });
    const gone = await prisma.syllabusUnit.deleteMany({ where: { examId: d.examId, stage: d.stage, code: { notIn: rows.map((r) => r.code) } } });
    // pattern: one ExamPaper per written paper (mains) so the pattern screen can list them
    let papers = 0;
    // prelims papers (PRE_GS / PRE_CSAT) already exist with their real question counts: never overwrite them
    for (const p of d.stage === 'mains' ? d.papers : []) {
      const data = { examId: d.examId, code: p.code, stage: d.stage, nameEn: p.en, nameHi: p.hi, questionCount: 0, totalMarks: p.marks ?? 0, durationMin: p.minutes ?? 0, correctMarks: 0, negativeFraction: 0, sort: 100 + p.no, active: true, countsTowardMerit: true };
      await prisma.examPaper.upsert({ where: { examId_code: { examId: d.examId, code: p.code } }, update: data, create: { id: `${d.examId}_${p.code}`.toLowerCase(), ...data } });
      papers++;
    }
    if (d.stage === 'mains') {
      const iv = { examId: d.examId, code: 'INTERVIEW', stage: 'interview', nameEn: 'Interview / Personality test', nameHi: 'साक्षात्कार / व्यक्तित्व परीक्षण', questionCount: 0, totalMarks: 150, durationMin: 0, correctMarks: 0, negativeFraction: 0, sort: 200, active: true, countsTowardMerit: true };
      await prisma.examPaper.upsert({ where: { examId_code: { examId: d.examId, code: 'INTERVIEW' } }, update: iv, create: { id: `${d.examId}_interview`, ...iv } });
    }
    console.log(`${rows.length} syllabus units loaded (${gone.count} removed), ${papers} papers`);
  } finally { await prisma.$disconnect(); }
})().catch((e) => { console.error(e); process.exit(1); });
