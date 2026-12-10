// Loads the day-wise current-affairs feed (tools/notes/ca_feed.py output) into CurrentAffair (idempotent: same date + region + headline is skipped).
//   node import-ca-feed.js --file ca-feed.json | --s3 s3://bucket/key.json  [--access free|paid]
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
  const items = await load();
  const prisma = new PrismaClient();
  try {
    const have = new Set((await prisma.currentAffair.findMany({ select: { date: true, category: true, titleEn: true } })).map((r) => `${r.date.toISOString().slice(0, 10)}|${r.category}|${r.titleEn}`));
    const fresh = items.filter((i) => !have.has(`${i.date}|${i.category}|${i.titleEn}`));
    for (let k = 0; k < fresh.length; k += 500) {
      await prisma.currentAffair.createMany({ data: fresh.slice(k, k + 500).map((i) => ({ date: new Date(i.date), category: i.category, titleEn: i.titleEn, titleHi: i.titleHi, summaryEn: i.summaryEn, summaryHi: i.summaryHi, angleEn: i.angleEn, angleHi: i.angleHi, topicCode: i.topic, tags: i.tags, sourceUrl: i.sourceUrl, access: arg('access', 'free'), status: 'published' })) });
    }
    console.log(`${fresh.length} current-affairs items created, ${items.length - fresh.length} already there`);
  } finally { await prisma.$disconnect(); }
})().catch((e) => { console.error(e); process.exit(1); });
