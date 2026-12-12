// Re-files the CGPSC Mains notes into the study-notes tab layout: one tab per paper, and inside a tab one notes document per
// subject (Paper 3 -> Indian History / Constitution & Polity / Public Administration / Chhattisgarh History, and so on).
// Chapters keep their ids, progress and bookmarks: only the document they sit in changes. Idempotent.
//   node restructure-mains-notes.js [--dry]
const NAMES = {
  3: [
    ['HISTORY', 'Indian History Notes', 'भारतीय इतिहास नोट्स', 1, 3],
    ['POLITY', 'Indian Constitution & Polity Notes', 'भारतीय संविधान एवं राजव्यवस्था नोट्स', 4, 4],
    ['PUBADMIN', 'Public Administration Notes', 'लोक प्रशासन नोट्स', 5, 5],
    ['CGHISTORY', 'Chhattisgarh History Notes', 'छत्तीसगढ़ इतिहास नोट्स', 6, 999],
  ],
  4: [
    ['SCIENCE', 'General Science Notes', 'सामान्य विज्ञान नोट्स', 1, 16],
    ['APTITUDE', 'Aptitude & Mathematics Notes', 'योग्यता एवं गणित नोट्स', 17, 22],
    ['APPLIED', 'Applied & Behavioural Science Notes', 'एप्लाईड एवं व्यवहारिक विज्ञान नोट्स', 23, 999],
  ],
  5: [
    ['ECONOMY', 'Indian & CG Economy Notes', 'भारत एवं छत्तीसगढ़ की अर्थव्यवस्था नोट्स', 1, 3],
    ['GEOINDIA', 'Geography of India Notes', 'भारत का भूगोल नोट्स', 4, 9],
    ['GEOCG', 'Geography of Chhattisgarh Notes', 'छत्तीसगढ़ का भूगोल नोट्स', 10, 999],
  ],
  6: [
    ['PHILOSOPHY', 'Philosophy Notes', 'दर्शनशास्त्र नोट्स', 1, 12],
    ['SOCIOLOGY', 'Sociology Notes', 'समाजशास्त्र नोट्स', 13, 13],
    ['CGCULTURE', 'CG Art & Culture Notes', 'छत्तीसगढ़ कला एवं संस्कृति नोट्स', 14, 999],
  ],
  7: [
    ['WELFARE', 'Welfare & Laws Notes', 'कल्याण एवं कानून नोट्स', 1, 1],
    ['ORGSPORTS', 'Organisations & Sports Notes', 'संगठन एवं खेल नोट्स', 2, 2],
    ['EDUCATION', 'Education Notes', 'शिक्षा नोट्स', 3, 999],
  ],
};
// Paper 1 (language) and Paper 2 (essay) already have their own documents: only name, tab and language are fixed
const FIXED = [
  { code: 'SAMHINDI', area: 'mains_p1', sort: 101, nameEn: 'Hindi Language Notes', nameHi: 'हिन्दी भाषा नोट्स' },
  { code: 'GENENG', area: 'mains_p1', sort: 102, nameEn: 'English Language Notes', nameHi: 'अंग्रेज़ी भाषा नोट्स' },
  { code: 'CGBHASHA', area: 'mains_p1', sort: 103, nameEn: 'Chhattisgarhi Language Notes', nameHi: 'छत्तीसगढ़ी भाषा नोट्स' },
  { code: 'MAINS1EN', area: 'mains_p1', sort: 104, nameEn: 'Paper 1 — Complete Guide', nameHi: 'प्रश्न-पत्र 1 — सम्पूर्ण मार्गदर्शिका' },
  { code: 'MAINS1HI', area: 'mains_p1', sort: 104, nameEn: 'Paper 1 — Complete Guide', nameHi: 'प्रश्न-पत्र 1 — सम्पूर्ण मार्गदर्शिका' },
  { code: 'MAINS2EN', area: 'mains_p2', sort: 201, nameEn: 'Essay Notes', nameHi: 'निबंध नोट्स' },
  { code: 'MAINS2HI', area: 'mains_p2', sort: 201, nameEn: 'Essay Notes', nameHi: 'निबंध नोट्स' },
];

async function restructure(prisma, { dry = false, log = console.log } = {}) {
  let moved = 0;
  for (const f of FIXED) {
    const s = await prisma.subject.findUnique({ where: { code: f.code } });
    if (!s) continue;
    // the three language documents are for everyone (Hindi / English / Chhattisgarhi), whatever the app language is
    const data = { area: f.area, sort: f.sort, nameEn: f.nameEn, nameHi: f.nameHi, ...(['SAMHINDI', 'GENENG', 'CGBHASHA'].includes(f.code) ? { lang: null } : {}) };
    if (!dry) await prisma.subject.update({ where: { code: f.code }, data });
    log(`doc ${f.code} -> ${f.area}`);
  }
  for (const [n, docs] of Object.entries(NAMES)) {
    for (const lang of ['EN', 'HI']) {
      const src = await prisma.subject.findUnique({ where: { code: `MAINS${n}${lang}` } });
      if (!src) continue;
      for (const [i, [key, en, hi, from, to]] of docs.entries()) {
        const code = `M${n}_${key}_${lang}`;
        const count = await prisma.note.count({ where: { subjectCode: src.code, sort: { gte: from, lte: to } } });
        const already = await prisma.note.count({ where: { subjectCode: code } });
        if (count === 0 && already === 0) continue;
        if (!dry) {
          await prisma.subject.upsert({
            where: { code },
            create: { code, nameEn: en, nameHi: hi, sort: Number(n) * 100 + i + 1, examId: src.examId, stage: 'mains', lang: src.lang, category: 'book', area: `mains_p${n}` },
            update: { nameEn: en, nameHi: hi, sort: Number(n) * 100 + i + 1, area: `mains_p${n}` },
          });
          await prisma.note.updateMany({ where: { subjectCode: src.code, sort: { gte: from, lte: to } }, data: { subjectCode: code } });
        }
        moved += count;
        log(`${src.code} sort ${from}-${to}: ${count} chapters -> ${code} (${en})`);
      }
    }
  }
  return moved;
}
module.exports = { restructure };

if (require.main === module) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  restructure(prisma, { dry: process.argv.includes('--dry') })
    .then((n) => console.log(`${n} chapters re-filed`))
    .catch((e) => { console.error(e); process.exit(1); })
    .finally(() => prisma.$disconnect());
}
