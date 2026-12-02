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
// the order of the document cards on the Notes home
const SORT = { CGM: 101, CGH: 102, INE: 103, INH: 104 }; // other documents take their order from the converter's --doc-order
const blurbOf = (n) => {
  const clean = (x) => x.replace(/\[\/?(b|i|k|h|sub|sup)\]/g, '').replace(/\s+/g, ' ').replace(/^(What will (you )?(learn|get)[^?]*\?|इस अध्याय से क्या[^?]*\?)\s*/i, '').trim();
  const blocks = n.sections.slice(0, 2).flatMap((x) => x.blocks).filter((x) => x.t === 'callout' || x.t === 'p');
  for (const x of blocks) {
    const t = clean(x.x || '');
    if (t.length > 40 && !/^(भाग|खंड|अध्याय|Part|Chapter)\b/i.test(t)) return t.length > 150 ? t.slice(0, 147).replace(/\s\S*$/, '') + '…' : t;
  }
  return '';
};
(async () => {
  const data = await load();
  const access = arg('access') || 'paid';
  const publish = flag('publish');
  const lang = data.lang === 'hi' ? 'hi' : 'en';
  const prisma = new PrismaClient();
  try {
    let topics = 0, sections = 0;
    for (const s of data.subjects) {
      if (!flagDry()) {
        const meta = { examId: (s.meta && s.meta.exam) || null, stage: (s.meta && s.meta.stage) || 'both', category: (s.meta && s.meta.category) || 'book', lang };
        await prisma.subject.upsert({
          where: { code: s.code },
          create: { code: s.code, nameEn: s.title, nameHi: s.title, sort: SORT[s.code] ?? 100 + s.order, ...meta },
          update: { nameEn: s.title, nameHi: s.title, sort: SORT[s.code] ?? 100 + s.order, ...meta },
        });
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
          create: { id: n.id, subjectCode: s.code, titleEn: n.title, titleHi: n.title, access, sections: merged, sort: n.order, part: n.part || '', blurb: blurbOf(n), published: publish },
          update: { ...titles, subjectCode: s.code, sections: merged, sort: n.order, part: n.part || '', blurb: blurbOf(n), version: { increment: 1 }, ...(publish ? { published: true } : {}) },
        });
      }
    }
    if (!flagDry()) { // the first import grouped chapters into one subject per Part: drop those now-empty subjects
      const gone = await prisma.subject.deleteMany({ where: { code: { startsWith: `${data.prefix}_P` }, notes: { none: {} }, topics: { none: {} } } });
      if (gone.count) console.log(`removed ${gone.count} empty old subjects`);
    }
    console.log(`${flagDry() ? 'would import' : 'imported'} ${data.subjects.length} subjects, ${topics} topics, ${sections} subtopics${publish ? ' (published)' : ' (drafts: publish from the admin panel or re-run with --publish)'}`);
  } finally { await prisma.$disconnect(); }
})();
function flagDry() { return flag('dry'); }
