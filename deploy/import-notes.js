// Loads notes produced by tools/notes/docx_to_notes.py into the database (idempotent: running it again updates the same topics).
//   node import-notes.js --file notes.json [--s3 s3://bucket/key.json] [--publish] [--access paid|free] [--dry]
// Production: run inside the api image (see tools/notes/README.md). Pictures must already be uploaded to s3://MEDIA_BUCKET/notes/img/.
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const flag = (n) => process.argv.includes(`--${n}`);
async function load() {
  const s3 = arg('s3');
  if (s3) {
    const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
    const [, , bucket, ...rest] = s3.split('/');
    const r = await new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' }).send(new GetObjectCommand({ Bucket: bucket, Key: rest.join('/') }));
    return JSON.parse(await r.Body.transformToString());
  }
  return JSON.parse(fs.readFileSync(arg('file'), 'utf8'));
}
(async () => {
  const data = await load();
  const access = arg('access') || 'paid';
  const publish = flag('publish');
  const lang = data.lang === 'hi' ? 'hi' : 'en';
  const prisma = new PrismaClient();
  try {
    let topics = 0, sections = 0;
    for (const s of data.subjects) {
      const names = lang === 'hi' ? { nameHi: s.title } : { nameEn: s.title };
      if (!flagDry()) {
        const old = await prisma.subject.findUnique({ where: { code: s.code } });
        await prisma.subject.upsert({
          where: { code: s.code },
          create: { code: s.code, nameEn: s.title, nameHi: s.title, sort: 100 + s.order },
          update: { ...names, sort: 100 + s.order },
        });
        void old;
      }
      for (const n of s.notes) {
        const secs = n.sections.map((x) => ({ anchor: x.anchor, [lang]: { title: x.title, blocks: x.blocks } }));
        topics++; sections += secs.length;
        if (flagDry()) continue;
        const prev = await prisma.note.findUnique({ where: { id: n.id } });
        let merged = secs;
        if (prev && Array.isArray(prev.sections)) { // keep the other language when a Hindi file is imported after the English one
          const byAnchor = new Map(prev.sections.map((p) => [p.anchor, p]));
          merged = secs.map((x) => ({ ...(byAnchor.get(x.anchor) || {}), ...x }));
        }
        const titles = lang === 'hi' ? { titleHi: n.title } : { titleEn: n.title };
        await prisma.note.upsert({
          where: { id: n.id },
          create: { id: n.id, subjectCode: s.code, titleEn: n.title, titleHi: n.title, access, sections: merged, sort: n.order, published: publish },
          update: { ...titles, subjectCode: s.code, sections: merged, sort: n.order, version: { increment: 1 }, ...(publish ? { published: true } : {}) },
        });
      }
    }
    console.log(`${flagDry() ? 'would import' : 'imported'} ${data.subjects.length} subjects, ${topics} topics, ${sections} subtopics${publish ? ' (published)' : ' (drafts: publish from the admin panel or re-run with --publish)'}`);
  } finally { await prisma.$disconnect(); }
})();
function flagDry() { return flag('dry'); }
