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
  async library(userId: string, f: { lang?: 'en' | 'hi'; exam?: string; stage?: 'prelims' | 'mains' }) {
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
    const inLang = subjects.filter((s) => !f.lang || !s.lang || s.lang === f.lang);
    const examIds = new Set(inLang.map((s) => s.examId).filter(Boolean) as string[]);
    const exams = examRows.filter((e) => examIds.has(e.id));
    const exam = f.exam && exams.some((e) => e.id === f.exam) ? f.exam : exams[0]?.id;
    const ofExam = inLang.filter((s) => !s.examId || s.examId === exam);
    const stages = (['prelims', 'mains'] as const).filter((st) => ofExam.some((s) => s.stage === 'both' || s.stage === st));
    const stage = f.stage && stages.includes(f.stage) ? f.stage : stages[0];
    const finished = new Set(done.map((d) => d.noteId));
    const out = ofExam
      .filter((s) => s.stage === 'both' || s.stage === stage)
      .sort((x, y) => (x.category === y.category ? 0 : x.category === 'book' ? -1 : 1))
      .map((s) => {
        const topics = rows
          .filter((n) => n.subjectCode === s.code)
          .map((n) => ({ id: n.id, titleEn: n.titleEn, titleHi: n.titleHi, access: n.access, part: n.part, blurb: n.blurb, sectionCount: n.sections, readMinutes: minutes(n.chars), completed: finished.has(n.id) }));
        return { code: s.code, nameEn: s.nameEn, nameHi: s.nameHi, category: s.category, lang: s.lang, topics, completedCount: topics.filter((t) => t.completed).length };
      })
      .filter((s) => s.topics.length > 0);
    return { exams, exam: exam ?? null, stages, stage: stage ?? null, subjects: out, premium: paid, freeSections };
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
    const siblings = await this.prisma.note.findMany({ where: { published: true }, select: { id: true, subjectCode: true, titleEn: true, titleHi: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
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
