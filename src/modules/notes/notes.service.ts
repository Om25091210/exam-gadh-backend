import { Injectable } from '@nestjs/common';
import { AccessLevel } from '@prisma/client';
import { AccessService } from '../../access/access.service';
import { notFound } from '../../common/api-error';
import { PrismaService } from '../../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { StorageService } from '../storage/storage.service';

interface Block { t: string; k?: string; [key: string]: unknown }
interface Lang { title: string; blocks: Block[] }
interface Section { anchor: string; en?: Lang; hi?: Lang }

/** Rough reading time: the stored JSON is ~1,300 characters per minute of reading at 220 words/min. */
const minutes = (chars: number) => Math.max(1, Math.round(chars / 1300));
const IMAGE_LINK_SECONDS = 3600;
const MONTHLY = /^(monthly|मासिक)$/i;
/** The order the syllabus areas are listed in */
export const AREA_ORDER = ['mains_p1', 'mains_p2', 'mains_p3', 'mains_p4', 'mains_p5', 'mains_p6', 'mains_p7', 'indian_gs', 'cg_gs', 'maths', 'reasoning', 'language', 'other'];

@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Documents ("subjects") -> chapters with the student's progress, filtered by exam, stage and language.
   * A document with no exam shows under every exam; stage "both" shows under prelims and mains; no language shows in both languages.
   * No note bodies are read: sizes come from the database.
   */
  async library(userId: string, f: { lang?: 'en' | 'hi'; exam?: string; stage?: 'prelims' | 'mains'; area?: string; code?: string }) {
    const [subjects, rows, done, paid, freeSections, examRows] = await Promise.all([
      this.prisma.subject.findMany({ where: { notes: { some: { published: true } } }, orderBy: [{ sort: 'asc' }, { code: 'asc' }] }),
      this.prisma.$queryRaw<Array<{ id: string; subjectCode: string; titleEn: string; titleHi: string; access: AccessLevel; sort: number; part: string; blurb: string; sections: number; chars: number }>>`
        SELECT "id", "subjectCode", "titleEn", "titleHi", "access", "sort", "part", "blurb", jsonb_array_length("sections")::int AS sections, length("sections"::text)::int AS chars
        FROM "Note" WHERE "published" = true ORDER BY "sort", "id"`,
      this.prisma.noteRead.findMany({ where: { userId }, select: { noteId: true } }),
      this.access.hasPaidAccess(userId),
      this.settings.get('notes.freeSections'),
      this.prisma.exam.findMany({ where: { active: true }, orderBy: { sort: 'asc' }, select: { id: true, shortEn: true, shortHi: true } }),
    ]);
    // current affairs live in their own section; the notes library shows books and guides only
    const inLang = subjects.filter((s) => s.category === 'book' && (!f.lang || !s.lang || s.lang === f.lang));
    const examIds = new Set(inLang.map((s) => s.examId).filter(Boolean) as string[]);
    const mine = f.exam ?? (await this.access.examFor(userId));
    // a student with a chosen exam sees only that exam's notes (even when it has none yet), never another exam's
    const exams = mine ? examRows.filter((e) => e.id === mine) : examRows.filter((e) => examIds.has(e.id));
    const exam = mine ?? exams[0]?.id;
    const ofExam = inLang.filter((s) => !s.examId || s.examId === exam);
    const stages = (['prelims', 'mains'] as const).filter((st) => ofExam.some((s) => s.stage === 'both' || s.stage === st));
    const stage = f.stage && stages.includes(f.stage) ? f.stage : stages[0];
    const finished = new Set(done.map((d) => d.noteId));
    // opening one document (`code`) must work whatever exam/stage the list was last showing
    const ofStage = f.code ? inLang.filter((s) => s.code === f.code) : ofExam.filter((s) => s.stage === 'both' || s.stage === stage);
    const areaCount = new Map<string, number>();
    for (const s of ofStage) areaCount.set(s.area ?? 'other', (areaCount.get(s.area ?? 'other') ?? 0) + 1);
    const areas = AREA_ORDER.filter((a) => areaCount.has(a)).map((a) => ({ area: a, count: areaCount.get(a)! }));
    const area = !f.code && f.area && areaCount.has(f.area) ? f.area : null;
    const out = ofStage
      .filter((s) => !area || (s.area ?? 'other') === area)
      .sort((x, y) => (x.category === y.category ? 0 : x.category === 'book' ? -1 : 1))
      .map((s) => {
        const topics = rows
          .filter((n) => n.subjectCode === s.code)
          .map((n) => ({ id: n.id, titleEn: n.titleEn, titleHi: n.titleHi, access: n.access, part: n.part, blurb: n.blurb, sectionCount: n.sections, readMinutes: minutes(n.chars), completed: finished.has(n.id) }));
        return { code: s.code, nameEn: s.nameEn, nameHi: s.nameHi, category: s.category, lang: s.lang, area: s.area, topics, completedCount: topics.filter((t) => t.completed).length };
      })
      .filter((s) => s.topics.length > 0);
    return { exams, exam: exam ?? null, stages, stage: stage ?? null, areas, area, subjects: out, premium: paid, freeSections };
  }

  /** Interview notes: the documents of category "interview" in the student's language, with their chapters. */
  async interviewNotes(userId: string, f: { lang?: 'en' | 'hi' }) {
    const [subjects, rows, done] = await Promise.all([
      this.prisma.subject.findMany({ where: { category: 'interview', notes: { some: { published: true } } }, orderBy: [{ sort: 'asc' }, { code: 'asc' }] }),
      this.prisma.$queryRaw<Array<{ id: string; subjectCode: string; titleEn: string; titleHi: string; access: AccessLevel; part: string; blurb: string; sections: number; chars: number }>>`
        SELECT "id", "subjectCode", "titleEn", "titleHi", "access", "part", "blurb", jsonb_array_length("sections")::int AS sections, length("sections"::text)::int AS chars
        FROM "Note" WHERE "published" = true AND "subjectCode" IN (SELECT code FROM "Subject" WHERE category = 'interview') ORDER BY "sort", "id"`,
      this.prisma.noteRead.findMany({ where: { userId }, select: { noteId: true } }),
    ]);
    const finished = new Set(done.map((d) => d.noteId));
    const out = subjects
      .filter((s) => !f.lang || !s.lang || s.lang === f.lang)
      .map((s) => {
        const topics = rows.filter((n) => n.subjectCode === s.code).map((n) => ({ id: n.id, titleEn: n.titleEn, titleHi: n.titleHi, access: n.access, part: n.part, blurb: n.blurb, sectionCount: n.sections, readMinutes: minutes(n.chars), completed: finished.has(n.id) }));
        return { code: s.code, nameEn: s.nameEn, nameHi: s.nameHi, category: s.category, lang: s.lang, area: s.area, topics, completedCount: topics.filter((t) => t.completed).length };
      })
      .filter((s) => s.topics.length > 0);
    return { subjects: out };
  }

  /**
   * Search every note by chapter title, subject name or part heading first, then by the text inside
   * (section titles and paragraphs). Interview notes are included; current-affairs digests are not (they have their own search).
   */
  async search(userId: string, f: { q: string; lang?: 'en' | 'hi' }) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; subjectCode: string; titleEn: string; titleHi: string; access: AccessLevel; part: string; nameEn: string; nameHi: string; category: string; lang: string | null; rank: number }>>`
      SELECT n."id", n."subjectCode", n."titleEn", n."titleHi", n."access", n."part", s."nameEn", s."nameHi", s."category", s."lang",
        CASE WHEN n."titleEn" ILIKE ${like} OR n."titleHi" ILIKE ${like} THEN 0
             WHEN s."nameEn" ILIKE ${like} OR s."nameHi" ILIKE ${like} OR n."part" ILIKE ${like} OR n."blurb" ILIKE ${like} THEN 1
             ELSE 2 END AS rank
      FROM "Note" n JOIN "Subject" s ON s."code" = n."subjectCode"
      WHERE n."published" = true AND s."category" IN ('book', 'interview')
        AND (${f.lang ?? null}::text IS NULL OR s."lang" IS NULL OR s."lang" = ${f.lang ?? null})
        AND (n."titleEn" ILIKE ${like} OR n."titleHi" ILIKE ${like} OR s."nameEn" ILIKE ${like} OR s."nameHi" ILIKE ${like} OR n."part" ILIKE ${like} OR n."blurb" ILIKE ${like} OR n."sections"::text ILIKE ${like})
      ORDER BY rank, s."sort", n."sort", n."id" LIMIT 40`;
    const read = new Set((await this.prisma.noteRead.findMany({ where: { userId, noteId: { in: rows.map((r) => r.id) } }, select: { noteId: true } })).map((r) => r.noteId));
    return { items: rows.map((r) => ({ id: r.id, subjectCode: r.subjectCode, titleEn: r.titleEn, titleHi: r.titleHi, access: r.access, part: r.part, subjectEn: r.nameEn, subjectHi: r.nameHi, category: r.category, inTitle: r.rank < 2, completed: read.has(r.id) })) };
  }

  /**
   * The current-affairs section: one entry per region (Chhattisgarh, India) in the student's language, each with the
   * topic-wise notes and one note per month, with the student's progress.
   */
  async compilations(userId: string, f: { lang?: 'en' | 'hi' }) {
    const [subjects, rows, done, paid, freeSections] = await Promise.all([
      this.prisma.subject.findMany({ where: { category: 'current_affairs', notes: { some: { published: true } } }, orderBy: [{ sort: 'asc' }, { code: 'asc' }] }),
      this.prisma.$queryRaw<Array<{ id: string; subjectCode: string; titleEn: string; titleHi: string; access: AccessLevel; sort: number; part: string; blurb: string; sections: number }>>`
        SELECT "id", "subjectCode", "titleEn", "titleHi", "access", "sort", "part", "blurb", jsonb_array_length("sections")::int AS sections
        FROM "Note" WHERE "published" = true AND "subjectCode" IN (SELECT code FROM "Subject" WHERE category = 'current_affairs') ORDER BY "sort", "id"`,
      this.prisma.noteRead.findMany({ where: { userId }, select: { noteId: true } }),
      this.access.hasPaidAccess(userId),
      this.settings.get('notes.freeSections'),
    ]);
    const finished = new Set(done.map((d) => d.noteId));
    const regions = subjects
      .filter((s) => !f.lang || !s.lang || s.lang === f.lang)
      .map((s) => {
        const notes = rows.filter((n) => n.subjectCode === s.code).map((n) => ({ id: n.id, titleEn: n.titleEn, titleHi: n.titleHi, access: n.access, part: n.part, blurb: n.blurb, sectionCount: n.sections, sort: n.sort, completed: finished.has(n.id) }));
        const monthly = notes.filter((n) => MONTHLY.test(n.part));
        return {
          region: /^CA(CG|CHH)/i.test(s.code) ? ('CG' as const) : ('NAT' as const),
          code: s.code, nameEn: s.nameEn, nameHi: s.nameHi, lang: s.lang,
          topics: notes.filter((n) => !MONTHLY.test(n.part)),
          months: monthly.map((n) => ({ ...n, month: n.sort > 100 && n.sort <= 112 ? n.sort - 100 : null })),
          completedCount: notes.filter((n) => n.completed).length,
        };
      })
      .filter((r) => r.topics.length + r.months.length > 0)
      .sort((a, b) => (a.region === b.region ? 0 : a.region === 'CG' ? -1 : 1));
    return { regions, premium: paid, freeSections };
  }

  async get(userId: string, id: string) {
    const note = await this.prisma.note.findFirst({ where: { id, published: true }, include: { subject: true } });
    if (!note) throw notFound('Note');
    const [paid, freeSections, liked, likes, read] = await Promise.all([
      this.access.hasPaidAccess(userId),
      this.settings.get('notes.freeSections'),
      this.prisma.noteLike.findUnique({ where: { userId_noteId: { userId, noteId: id } } }),
      this.prisma.noteLike.count({ where: { noteId: id } }),
      this.prisma.noteRead.findUnique({ where: { userId_noteId: { userId, noteId: id } } }),
    ]);
    const full = note.access === AccessLevel.free || paid;
    const raw = (Array.isArray(note.sections) ? note.sections : []) as unknown as Section[];
    // The index always lists every subtopic; locked ones carry the title only, never the text or pictures.
    const sections = await Promise.all(
      raw.map(async (s, i) => {
        const locked = !full && i >= freeSections;
        const mk = async (l?: Lang) => {
          if (!l) return undefined;
          if (locked) return { title: l.title, blocks: [] };
          return { title: l.title, blocks: await Promise.all(l.blocks.map(async (b) => {
            // `x: ''` on pictures and tables keeps older app builds (which render every block's text) from crashing
            if (b.t === 'img' && b.k) return { x: '', ...b, u: await this.storage.presignDownload(`notes/${b.k}`, undefined, IMAGE_LINK_SECONDS) };
            return b.t === 'table' ? { x: '', ...b } : b;
          })) };
        };
        return { anchor: s.anchor, locked, en: await mk(s.en), hi: await mk(s.hi) };
      }),
    );
    const siblings = await this.prisma.note.findMany({ where: { published: true, subjectCode: note.subjectCode }, select: { id: true, subjectCode: true, titleEn: true, titleHi: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
    const at = siblings.findIndex((n) => n.id === id);
    const next = at >= 0 ? siblings[at + 1] : undefined;
    return {
      id: note.id,
      subjectCode: note.subjectCode,
      subjectNameEn: note.subject.nameEn,
      subjectNameHi: note.subject.nameHi,
      titleEn: note.titleEn,
      titleHi: note.titleHi,
      part: note.part,
      access: note.access,
      version: note.version,
      locked: !full,
      freeSections,
      completed: !!read,
      likes,
      liked: !!liked,
      sections,
      next: next ? { id: next.id, titleEn: next.titleEn, titleHi: next.titleHi } : null,
    };
  }

  async setRead(userId: string, id: string, done: boolean) {
    if (!(await this.prisma.note.findFirst({ where: { id, published: true }, select: { id: true } }))) throw notFound('Note');
    if (done) await this.prisma.noteRead.upsert({ where: { userId_noteId: { userId, noteId: id } }, create: { userId, noteId: id }, update: {} });
    else await this.prisma.noteRead.deleteMany({ where: { userId, noteId: id } });
    return { completed: done };
  }
}
