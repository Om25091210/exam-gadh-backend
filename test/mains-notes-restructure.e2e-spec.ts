import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy } from './fixtures';
import { bearer, createApp, login, resetDb } from './helpers';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { restructure } = require('../deploy/restructure-mains-notes.js') as { restructure: (p: PrismaService, o?: { dry?: boolean; log?: () => void }) => Promise<number> };

describe('Mains notes tabs (one per paper, one document per subject)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  beforeAll(async () => ({ app, prisma } = await createApp()));
  afterAll(() => app.close());
  beforeEach(async () => { await resetDb(prisma); await baseTaxonomy(prisma); });
  const http = () => request(app.getHttpServer());

  it('splits Paper 3 into subject documents, keeps Essay out of the Language tab, and is repeatable', async () => {
    const base = { examId: 'cgpsc', stage: 'mains', category: 'book' };
    await prisma.subject.createMany({ data: [
      { ...base, code: 'MAINS3HI', nameEn: 'P3', nameHi: 'प्र3', lang: 'hi', area: 'indian_gs' },
      { ...base, code: 'MAINS2HI', nameEn: 'P2', nameHi: 'प्र2', lang: 'hi', area: 'language' },
      { ...base, code: 'SAMHINDI', nameEn: 'सामान्य हिन्दी', nameHi: 'सामान्य हिन्दी', lang: 'hi', area: 'language' },
    ] });
    const titles = ['Ancient', 'Medieval', 'Modern', 'Constitution', 'Public Admin', 'CG History'];
    for (const [i, t] of titles.entries()) await prisma.note.create({ data: { id: `p3-${i + 1}`, subjectCode: 'MAINS3HI', titleEn: t, titleHi: t, sort: i + 1, sections: [], published: true } });
    await prisma.note.create({ data: { id: 'essay', subjectCode: 'MAINS2HI', titleEn: 'Essay', titleHi: 'निबंध', sort: 1, sections: [], published: true } });
    await prisma.note.create({ data: { id: 'hindi', subjectCode: 'SAMHINDI', titleEn: 'Hindi', titleHi: 'हिन्दी', sort: 1, sections: [], published: true } });

    expect(await restructure(prisma, { log: () => undefined })).toBe(6);
    expect(await restructure(prisma, { log: () => undefined })).toBe(0); // second run: nothing left to move
    expect((await prisma.note.findMany({ where: { subjectCode: 'M3_HISTORY_HI' } })).map((n) => n.id).sort()).toEqual(['p3-1', 'p3-2', 'p3-3']);
    expect(await prisma.note.count({ where: { subjectCode: 'M3_CGHISTORY_HI' } })).toBe(1);

    const s = await login(app, 'reader');
    const h = bearer(s.body.accessToken);
    const all = (await http().get('/v1/library/notes').query({ lang: 'hi', exam: 'cgpsc', stage: 'mains' }).set(h).expect(200)).body;
    expect(all.areas.map((a: { area: string }) => a.area)).toEqual(['mains_p1', 'mains_p2', 'mains_p3']);
    const p1 = (await http().get('/v1/library/notes').query({ lang: 'hi', exam: 'cgpsc', stage: 'mains', area: 'mains_p1' }).set(h).expect(200)).body;
    expect(p1.subjects.map((x: { code: string }) => x.code)).toEqual(['SAMHINDI']); // no Essay in the Language tab
    const p2 = (await http().get('/v1/library/notes').query({ lang: 'hi', exam: 'cgpsc', stage: 'mains', area: 'mains_p2' }).set(h).expect(200)).body;
    expect(p2.subjects.map((x: { code: string }) => x.code)).toEqual(['MAINS2HI']); // Essay has its own tab
  });
});
