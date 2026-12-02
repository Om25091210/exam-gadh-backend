// Places existing notes documents under an exam / stage / language.
//   node set-document-meta.js CGM:en CGH:hi INE:en INH:hi --exam cgpsc --stage both
const { PrismaClient } = require('@prisma/client');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
(async () => {
  const prisma = new PrismaClient();
  try {
    const remap = arg('remap-exam', ''); // e.g. cgpsc=002: documents imported with the default exam id move to the real one
    if (remap.includes('=')) { const [from, to] = remap.split('='); const r = await prisma.subject.updateMany({ where: { examId: from }, data: { examId: to } }); console.log(`${r.count} documents moved from exam ${from} to ${to}`); }
    for (const spec of process.argv.slice(2).filter((x) => /^[A-Z0-9_]+:(en|hi)$/.test(x))) {
      const [code, lang] = spec.split(':');
      const r = await prisma.subject.updateMany({ where: { code }, data: { examId: arg('exam', null), stage: arg('stage', 'both'), lang, category: arg('category', 'book') } });
      console.log(`${code}: ${r.count ? 'updated' : 'not found'}`);
    }
  } finally { await prisma.$disconnect(); }
})();
