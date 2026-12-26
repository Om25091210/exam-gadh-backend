import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AccessService } from '../../access/access.service';
import { ApiError, badRequest, notFound } from '../../common/api-error';
import { Clock } from '../../common/clock';
import { istDateString } from '../../common/ist';
import { PrismaService } from '../../prisma/prisma.service';
import { addDays, GenTask, generatePlan, Routine, SyllabusItem } from './planner.engine';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const minute = z.number().int().min(0).max(1439);
const routineShape = {
  hoursPerDay: z.number().min(0.5).max(12),
  studyDays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  wakeMin: minute,
  bedMin: minute,
  workStartMin: minute.nullable().optional(),
  workEndMin: minute.nullable().optional(),
  window: z.enum(['early', 'morning', 'afternoon', 'evening', 'night']),
  level: z.enum(['beginner', 'intermediate', 'advanced']),
  remindersOn: z.boolean().optional(),
  wakeAlarmOn: z.boolean().optional(),
  examDate: ymd.nullable().optional(),
};

const checkRoutine = (v: { wakeMin?: number; bedMin?: number; workStartMin?: number | null; workEndMin?: number | null }, ctx: z.RefinementCtx) => {
  if (v.wakeMin !== undefined && v.bedMin !== undefined && v.bedMin < v.wakeMin + 120) ctx.addIssue({ code: 'custom', path: ['bedMin'], message: 'Bed time must be after waking up' });
  const hasStart = v.workStartMin != null;
  const hasEnd = v.workEndMin != null;
  if (hasStart !== hasEnd) ctx.addIssue({ code: 'custom', path: ['workEndMin'], message: 'Give both work start and end' });
  if (hasStart && hasEnd && v.workEndMin! <= v.workStartMin!) ctx.addIssue({ code: 'custom', path: ['workEndMin'], message: 'Work must end after it starts' });
};

export const createBody = z.object({ examId: z.string().min(1).max(40), stage: z.enum(['prelims', 'mains']), ...routineShape, subjectBias: z.record(z.string(), z.number().int().min(-1).max(1)).optional() }).superRefine(checkRoutine);
export const updateBody = z.object({ ...Object.fromEntries(Object.entries(routineShape).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])), subjectBias: z.record(z.string(), z.number().int().min(-1).max(1)).optional() } as { [K in keyof typeof routineShape]: z.ZodOptional<(typeof routineShape)[K]> } & { subjectBias: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodNumber>> }).superRefine(checkRoutine);
export const calendarQuery = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) });
export const syllabusQuery = z.object({ examId: z.string().min(1).max(40), stage: z.enum(['prelims', 'mains']) });
export const dayQuery = z.object({ date: ymd.optional() });
export const moveBody = z.object({ date: ymd, startMin: minute.optional() });

const FREE_PLANS = 1;
const FREE_EDITS = 1;
const PREMIUM_PLANS = 5;
const PREMIUM_EDITS = 3;

type Plan = Prisma.UserStudyPlanGetPayload<object>;
const istMinutes = (d: Date) => Math.floor(((d.getTime() + 5.5 * 3_600_000) % 86_400_000) / 60_000);

@Injectable()
export class StudyPlannerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly access: AccessService,
  ) {}

  /** Free students plan once and may change that plan once; paid students get 5 plans with 3 changes each. */
  async limits(userId: string, plan?: { editCount: number } | null) {
    const premium = await this.access.hasPaidAccess(userId);
    const plansMax = premium ? PREMIUM_PLANS : FREE_PLANS;
    const editsMax = premium ? PREMIUM_EDITS : FREE_EDITS;
    const plansUsed = await this.prisma.userStudyPlan.count({ where: { userId } });
    return { premium, plansUsed, plansMax, editsUsed: plan?.editCount ?? 0, editsMax };
  }

  // ---------------------------------------------------------------- options (stages come from the database)
  async options(userId: string) {
    const [exams, user] = await Promise.all([
      this.prisma.exam.findMany({ where: { active: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }], include: { papers: { where: { active: true }, select: { stage: true } } } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { targetExam: true } }),
    ]);
    const out = [];
    // the planner is for the exam the student chose (every exam only while none is chosen yet)
    for (const e of exams.filter((x) => !user?.targetExam || x.id === user.targetExam)) {
      const stages: { stage: 'prelims' | 'mains'; items: number }[] = [{ stage: 'prelims', items: (await this.syllabus(e.id, 'prelims', userId, 'hi')).length }];
      if (e.hasMains || e.papers.some((p) => p.stage === 'mains')) stages.push({ stage: 'mains', items: (await this.syllabus(e.id, 'mains', userId, 'hi')).length });
      out.push({ id: e.id, nameEn: e.nameEn, nameHi: e.nameHi, shortEn: e.shortEn, shortHi: e.shortHi, stages });
    }
    return { targetExam: user?.targetExam ?? null, exams: out, limits: await this.limits(userId) };
  }

  /** Syllabus of an exam stage: the subjects linked to its papers, else the test chapters (prelims) / mains note chapters (mains). */
  private async syllabus(examId: string, stage: 'prelims' | 'mains', userId: string, lang: string): Promise<SyllabusItem[]> {
    const stats = new Map((await this.prisma.userTopicStat.findMany({ where: { userId } })).map((s) => [s.topicCode, s]));
    const acc = (code: string) => {
      const s = stats.get(code);
      return s && s.attempted >= 5 ? Math.round((s.correct / s.attempted) * 100) : null;
    };
    // the official syllabus of the stage, when loaded: subject level, never chapters.
    // prelims: one item per syllabus subject; mains: one item per part (subject) of each paper
    const units = await this.prisma.syllabusUnit.findMany({ where: { examId, stage }, orderBy: { sort: 'asc' } });
    if (units.length) {
      if (stage === 'prelims') {
        return units.map((u) => ({ code: `s:${u.code}`, subjectCode: u.code, subjectEn: u.nameEn, subjectHi: u.nameHi, nameEn: u.nameEn, nameHi: u.nameHi, baseMinutes: u.studyMin, accuracyPct: null, refKind: 'syllabus' as const, refId: u.id }));
      }
      const groups = new Map<string, typeof units>();
      for (const u of units) groups.set(`${u.paperCode}:${u.partNo}`, [...(groups.get(`${u.paperCode}:${u.partNo}`) ?? []), u]);
      return [...groups.values()].map((g) => {
        const u = g[0];
        return { code: `s:${u.paperCode}:${u.partNo}`, subjectCode: u.paperCode, subjectEn: u.paperEn, subjectHi: u.paperHi, nameEn: u.partEn, nameHi: u.partHi, baseMinutes: g.reduce((n, x) => n + x.studyMin, 0), accuracyPct: null, refKind: 'syllabus' as const, refId: u.id };
      });
    }
    const links = await this.prisma.paperSubject.findMany({ where: { paper: { examId, stage, active: true } }, select: { subjectCode: true } });
    const linked = [...new Set(links.map((l) => l.subjectCode))];
    if (stage === 'prelims' || linked.length) {
      const topics = await this.prisma.topic.findMany({
        where: linked.length ? { subjectCode: { in: linked } } : { area: { not: null } },
        include: { subject: { select: { nameEn: true, nameHi: true, sort: true } } },
        orderBy: [{ subjectCode: 'asc' }, { sort: 'asc' }],
      });
      if (topics.length) {
        return topics
          .sort((a, b) => a.subject.sort - b.subject.sort || a.subjectCode.localeCompare(b.subjectCode) || a.sort - b.sort)
          .map((t) => ({ code: t.code, subjectCode: t.subjectCode, subjectEn: t.subject.nameEn, subjectHi: t.subject.nameHi, nameEn: t.nameEn, nameHi: t.nameHi, baseMinutes: Math.round(Math.min(150, Math.max(45, 90 * t.weight)) / 5) * 5, accuracyPct: acc(t.code), refKind: 'topic' as const, refId: t.code }));
      }
    }
    // otherwise: chapters of the published notes books for this exam
    const notes = await this.prisma.note.findMany({
      where: { published: true, subject: { category: 'book', stage: { in: [stage, 'both'] }, OR: [{ examId }, { examId: null }], AND: [{ OR: [{ lang }, { lang: null }] }] } },
      include: { subject: { select: { code: true, nameEn: true, nameHi: true, sort: true } } },
    });
    return notes
      .sort((a, b) => a.subject.sort - b.subject.sort || a.subjectCode.localeCompare(b.subjectCode) || a.sort - b.sort || a.id.localeCompare(b.id))
      .map((n) => {
        const chars = JSON.stringify(n.sections ?? []).length;
        return { code: `n:${n.id}`, subjectCode: n.subjectCode, subjectEn: n.subject.nameEn, subjectHi: n.subject.nameHi, nameEn: n.titleEn, nameHi: n.titleHi, baseMinutes: Math.round(Math.min(180, Math.max(30, chars / 600)) / 5) * 5, accuracyPct: null, refKind: 'note' as const, refId: n.id };
      });
  }

  /** The official syllabus of an exam stage, paper by paper, with the notes book of each paper when there is one. */
  async officialSyllabus(examId: string, stage: 'prelims' | 'mains', lang: string) {
    const units = await this.prisma.syllabusUnit.findMany({ where: { examId, stage }, orderBy: { sort: 'asc' } });
    const codes = stage !== 'mains' ? [] : [...new Set(units.map((u) => u.paperNo))].flatMap((n) => [`MAINS${n}EN`, `MAINS${n}HI`]);
    const docs = new Set((await this.prisma.subject.findMany({ where: { code: { in: codes }, notes: { some: { published: true } } }, select: { code: true } })).map((d) => d.code));
    const papers = new Map<string, { paperCode: string; paperNo: number; paperEn: string; paperHi: string; noteEn: string; noteHi: string; marks: number; minutes: number; notesCode: string | null; notesArea: string | null; parts: Map<number, { partNo: number; partEn: string; partHi: string; units: Array<{ id: string; code: string; nameEn: string; nameHi: string; detailEn: string; detailHi: string; studyMin: number }> }> }>();
    for (const u of units) {
      const doc = `MAINS${u.paperNo}${lang === 'en' ? 'EN' : 'HI'}`;
      const p = papers.get(u.paperCode) ?? { paperCode: u.paperCode, paperNo: u.paperNo, paperEn: u.paperEn, paperHi: u.paperHi, noteEn: u.paperNoteEn, noteHi: u.paperNoteHi, marks: u.marks, minutes: u.minutes, notesCode: docs.has(doc) ? doc : null, notesArea: stage === 'mains' ? `mains_p${u.paperNo}` : null, parts: new Map() };
      const part = p.parts.get(u.partNo) ?? { partNo: u.partNo, partEn: u.partEn, partHi: u.partHi, units: [] };
      part.units.push({ id: u.id, code: u.code, nameEn: u.nameEn, nameHi: u.nameHi, detailEn: u.detailEn, detailHi: u.detailHi, studyMin: u.studyMin });
      p.parts.set(u.partNo, part);
      papers.set(u.paperCode, p);
    }
    return { examId, stage, papers: [...papers.values()].map((p) => ({ ...p, parts: [...p.parts.values()] })) };
  }

  // ---------------------------------------------------------------- create / update / regenerate
  private routineOf(p: Plan): Routine {
    return { hoursPerDay: p.hoursPerDay, studyDays: p.studyDays, wakeMin: p.wakeMin, bedMin: p.bedMin, workStartMin: p.workStartMin, workEndMin: p.workEndMin, window: p.window as Routine['window'], level: p.level as Routine['level'] };
  }

  async userLang(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { language: true } }))?.language ?? 'hi';
  }

  private row(planId: string, userId: string, t: GenTask): Prisma.UserStudyTaskCreateManyInput {
    return { planId, userId, date: t.date, startMin: t.startMin, minutes: t.minutes, type: t.type, key: t.key, topicCode: t.code, subjectCode: t.subjectCode, refKind: t.refKind, refId: t.refId, titleEn: t.titleEn, titleHi: t.titleHi, subjectEn: t.subjectEn, subjectHi: t.subjectHi, part: t.part, parts: t.parts };
  }

  async create(userId: string, b: z.infer<typeof createBody>) {
    const lim = await this.limits(userId);
    if (lim.plansUsed >= lim.plansMax) throw new ApiError(403, 'PLAN_LIMIT_REACHED', 'You have used all your study plans', lim);
    const exam = await this.prisma.exam.findFirst({ where: { id: b.examId, active: true }, select: { id: true, hasMains: true } });
    if (!exam) throw notFound('Exam');
    const opts = await this.options(userId);
    const stageOk = opts.exams.find((e) => e.id === exam.id)?.stages.some((s) => s.stage === b.stage);
    if (!stageOk) throw badRequest('STAGE_NOT_AVAILABLE', 'This exam has no such stage');
    const today = istDateString(this.clock.now());
    if (b.examDate && b.examDate <= today) throw badRequest('EXAM_DATE_PAST', 'Exam date must be in the future');
    const lang = await this.userLang(userId);
    const items = await this.syllabus(b.examId, b.stage, userId, lang);
    const bias = b.subjectBias ?? {};
    const routine: Routine = { hoursPerDay: b.hoursPerDay, studyDays: [...new Set(b.studyDays)].sort(), wakeMin: b.wakeMin, bedMin: b.bedMin, workStartMin: b.workStartMin ?? null, workEndMin: b.workEndMin ?? null, window: b.window, level: b.level };
    const gen = generatePlan({ today, nowMin: istMinutes(this.clock.now()), examDate: b.examDate ?? null, routine, items, bias });
    const id = await this.prisma.$transaction(async (tx) => {
      await tx.userStudyPlan.updateMany({ where: { userId, status: 'active' }, data: { status: 'archived' } });
      const plan = await tx.userStudyPlan.create({
        data: { userId, examId: b.examId, stage: b.stage, examDate: b.examDate ?? null, hoursPerDay: b.hoursPerDay, studyDays: routine.studyDays, wakeMin: b.wakeMin, bedMin: b.bedMin, workStartMin: routine.workStartMin, workEndMin: routine.workEndMin, window: b.window, level: b.level, remindersOn: b.remindersOn ?? true, wakeAlarmOn: b.wakeAlarmOn ?? true, subjectBias: bias, startDate: today, endDate: gen.endDate, warnings: gen.warnings as unknown as Prisma.InputJsonValue, stats: gen.stats },
      });
      await tx.userStudyTask.createMany({ data: gen.tasks.map((t) => this.row(plan.id, userId, t)) });
      return plan.id;
    });
    void id;
    return this.mine(userId);
  }

  /** Re-plans everything not finished yet (missed tasks included) from now on, keeping what the student already did. */
  private async rebuild(plan: Plan) {
    const now = this.clock.now();
    const today = istDateString(now);
    const lang = await this.userLang(plan.userId);
    const items = await this.syllabus(plan.examId, plan.stage as 'prelims' | 'mains', plan.userId, lang);
    const finished = await this.prisma.userStudyTask.findMany({ where: { planId: plan.id, status: { in: ['done', 'skipped'] } }, select: { key: true, status: true, date: true, doneAt: true } });
    const done = new Map(finished.filter((t) => t.status === 'done').map((t) => [t.key, t.doneAt ? istDateString(t.doneAt) : t.date]));
    const skipped = new Set(finished.filter((t) => t.status === 'skipped').map((t) => t.key));
    const gen = generatePlan({ today, nowMin: istMinutes(now), examDate: plan.examDate, routine: this.routineOf(plan), items, bias: (plan.subjectBias ?? {}) as Record<string, number>, done, skipped });
    await this.prisma.$transaction(async (tx) => {
      await tx.userStudyTask.deleteMany({ where: { planId: plan.id, status: 'pending' } });
      const keep = new Set(finished.map((t) => t.key));
      await tx.userStudyTask.createMany({ data: gen.tasks.filter((t) => !keep.has(t.key)).map((t) => this.row(plan.id, plan.userId, t)) });
      await tx.userStudyPlan.update({ where: { id: plan.id }, data: { endDate: gen.endDate, warnings: gen.warnings as unknown as Prisma.InputJsonValue, stats: gen.stats } });
    });
  }

  private async active(userId: string): Promise<Plan> {
    const p = await this.prisma.userStudyPlan.findFirst({ where: { userId, status: 'active' } });
    if (!p) throw notFound('Study plan');
    return p;
  }

  async update(userId: string, b: z.infer<typeof updateBody>) {
    const p = await this.active(userId);
    const lim = await this.limits(userId, p);
    if (p.editCount >= lim.editsMax) throw new ApiError(403, 'EDIT_LIMIT_REACHED', 'You have used all changes for this plan', lim);
    const merged = { wakeMin: b.wakeMin ?? p.wakeMin, bedMin: b.bedMin ?? p.bedMin, workStartMin: b.workStartMin === undefined ? p.workStartMin : b.workStartMin, workEndMin: b.workEndMin === undefined ? p.workEndMin : b.workEndMin };
    const probs = checkRoutine as unknown as (v: typeof merged, c: z.RefinementCtx) => void;
    const issues: string[] = [];
    probs(merged, { addIssue: (i: { message?: string }) => issues.push(i.message ?? 'invalid') } as unknown as z.RefinementCtx);
    if (issues.length) throw badRequest('VALIDATION_FAILED', issues[0]);
    const today = istDateString(this.clock.now());
    if (b.examDate && b.examDate <= today) throw badRequest('EXAM_DATE_PAST', 'Exam date must be in the future');
    const updated = await this.prisma.userStudyPlan.update({
      where: { id: p.id },
      data: {
        hoursPerDay: b.hoursPerDay, studyDays: b.studyDays ? [...new Set(b.studyDays)].sort() : undefined, wakeMin: b.wakeMin, bedMin: b.bedMin,
        workStartMin: merged.workStartMin, workEndMin: merged.workEndMin, window: b.window, level: b.level, remindersOn: b.remindersOn, wakeAlarmOn: b.wakeAlarmOn,
        examDate: b.examDate === undefined ? undefined : b.examDate, subjectBias: b.subjectBias, editCount: { increment: 1 },
      },
    });
    await this.rebuild(updated);
    return this.mine(userId);
  }

  async reschedule(userId: string) {
    await this.rebuild(await this.active(userId));
    return this.mine(userId);
  }

  async remove(userId: string) {
    await this.prisma.userStudyPlan.updateMany({ where: { userId, status: 'active' }, data: { status: 'archived' } });
    return { ok: true };
  }

  // ---------------------------------------------------------------- reading
  private taskView(t: Prisma.UserStudyTaskGetPayload<object>) {
    return { id: t.id, date: t.date, startMin: t.startMin, minutes: t.minutes, type: t.type, topicCode: t.topicCode, subjectCode: t.subjectCode, refKind: t.refKind, refId: t.refId, titleEn: t.titleEn, titleHi: t.titleHi, subjectEn: t.subjectEn, subjectHi: t.subjectHi, part: t.part, parts: t.parts, status: t.status };
  }

  private planView(p: Plan) {
    return { id: p.id, examId: p.examId, stage: p.stage, examDate: p.examDate, hoursPerDay: p.hoursPerDay, studyDays: p.studyDays, wakeMin: p.wakeMin, bedMin: p.bedMin, workStartMin: p.workStartMin, workEndMin: p.workEndMin, window: p.window, level: p.level, remindersOn: p.remindersOn, wakeAlarmOn: p.wakeAlarmOn, subjectBias: p.subjectBias, startDate: p.startDate, endDate: p.endDate, warnings: p.warnings, stats: p.stats };
  }

  /** The plan, today's checklist, progress and the next few days of reminders in one call. */
  async mine(userId: string) {
    const p = await this.prisma.userStudyPlan.findFirst({ where: { userId, status: 'active' } });
    if (!p) return { plan: null };
    const today = istDateString(this.clock.now());
    const [exam, todayTasks, upcoming, grouped, missed, subjects] = await Promise.all([
      this.prisma.exam.findUnique({ where: { id: p.examId }, select: { nameEn: true, nameHi: true, shortEn: true, shortHi: true } }),
      this.prisma.userStudyTask.findMany({ where: { planId: p.id, date: today }, orderBy: { startMin: 'asc' } }),
      this.prisma.userStudyTask.findMany({ where: { planId: p.id, date: { gt: today, lte: addDays(today, 3) }, status: 'pending' }, orderBy: [{ date: 'asc' }, { startMin: 'asc' }] }),
      this.prisma.userStudyTask.groupBy({ by: ['status'], where: { planId: p.id }, _count: true }),
      this.prisma.userStudyTask.count({ where: { planId: p.id, date: { lt: today }, status: 'pending' } }),
      this.prisma.userStudyTask.findMany({ where: { planId: p.id, type: 'study' }, select: { subjectCode: true, subjectEn: true, subjectHi: true, part: true, parts: true, status: true } }),
    ]);
    const n = (s: string) => grouped.find((g) => g.status === s)?._count ?? 0;
    const total = n('pending') + n('done') + n('skipped');
    const bySubject = new Map<string, { subjectCode: string; subjectEn: string | null; subjectHi: string | null; total: number; done: number }>();
    for (const t of subjects) {
      if (!t.subjectCode || (t.part ?? 1) !== (t.parts ?? 1)) continue; // a topic counts once, on its last study block
      const e = bySubject.get(t.subjectCode) ?? { subjectCode: t.subjectCode, subjectEn: t.subjectEn, subjectHi: t.subjectHi, total: 0, done: 0 };
      e.total++;
      if (t.status === 'done') e.done++;
      bySubject.set(t.subjectCode, e);
    }
    const doneToday = todayTasks.filter((t) => t.status === 'done').length;
    return {
      plan: this.planView(p),
      limits: await this.limits(userId, p),
      exam,
      today,
      daysLeft: p.examDate ? Math.max(0, Math.round((new Date(`${p.examDate}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000)) : null,
      todayTasks: todayTasks.map((t) => this.taskView(t)),
      upcoming: upcoming.map((t) => this.taskView(t)),
      progress: { total, done: n('done'), skipped: n('skipped'), missed, pct: total ? Math.round((n('done') / total) * 100) : 0, doneToday, todayTotal: todayTasks.length },
      subjects: [...bySubject.values()],
    };
  }

  async calendar(userId: string, month: string) {
    const p = await this.active(userId);
    const from = `${month}-01`;
    const to = `${month}-31`;
    const tasks = await this.prisma.userStudyTask.findMany({ where: { planId: p.id, date: { gte: from, lte: to } }, orderBy: [{ date: 'asc' }, { startMin: 'asc' }] });
    const days = new Map<string, { date: string; total: number; done: number; mock: boolean; minutes: number }>();
    for (const t of tasks) {
      const d = days.get(t.date) ?? { date: t.date, total: 0, done: 0, mock: false, minutes: 0 };
      d.total++;
      d.minutes += t.minutes;
      if (t.status === 'done') d.done++;
      if (t.type === 'mock') d.mock = true;
      days.set(t.date, d);
    }
    return { month, days: [...days.values()], examDate: p.examDate };
  }

  async day(userId: string, date: string) {
    const p = await this.active(userId);
    const tasks = await this.prisma.userStudyTask.findMany({ where: { planId: p.id, date }, orderBy: { startMin: 'asc' } });
    return { date, tasks: tasks.map((t) => this.taskView(t)) };
  }

  /** Every subject of the plan's syllabus with its current focus setting, for the "edit subjects" screen. */
  async subjects(userId: string) {
    const p = await this.active(userId);
    const items = await this.syllabus(p.examId, p.stage as 'prelims' | 'mains', userId, await this.userLang(userId));
    const bias = (p.subjectBias ?? {}) as Record<string, number>;
    const m = new Map<string, { subjectCode: string; subjectEn: string; subjectHi: string; topics: number; minutes: number; weakTopics: number; bias: number }>();
    for (const i of items) {
      const e = m.get(i.subjectCode) ?? { subjectCode: i.subjectCode, subjectEn: i.subjectEn, subjectHi: i.subjectHi, topics: 0, minutes: 0, weakTopics: 0, bias: bias[i.subjectCode] ?? 0 };
      e.topics++;
      e.minutes += i.baseMinutes;
      if (i.accuracyPct != null && i.accuracyPct < 50) e.weakTopics++;
      m.set(i.subjectCode, e);
    }
    return { subjects: [...m.values()] };
  }

  // ---------------------------------------------------------------- tasks
  private async task(userId: string, id: string) {
    const t = await this.prisma.userStudyTask.findFirst({ where: { id, userId, plan: { status: 'active' } } });
    if (!t) throw notFound('Task');
    return t;
  }

  async setStatus(userId: string, id: string, status: 'done' | 'skipped' | 'pending') {
    const t = await this.task(userId, id);
    await this.prisma.userStudyTask.update({ where: { id: t.id }, data: { status, doneAt: status === 'done' ? this.clock.now() : null } });
    return this.mine(userId);
  }

  /** Move one pending task to another day / time (the rest of the plan stays as it is). */
  async move(userId: string, id: string, b: z.infer<typeof moveBody>) {
    const t = await this.task(userId, id);
    if (t.status !== 'pending') throw badRequest('TASK_NOT_PENDING', 'Only pending tasks can be moved');
    const today = istDateString(this.clock.now());
    if (b.date < today) throw badRequest('DATE_PAST', 'Pick today or a later day');
    const p = await this.active(userId);
    const startMin = b.startMin ?? t.startMin;
    if (p.workStartMin != null && p.workEndMin != null && startMin < p.workEndMin + 60 && startMin + t.minutes > p.workStartMin - 60) throw badRequest('IN_WORK_TIME', 'That time is too close to your work hours');
    if (startMin < p.wakeMin + 30 || startMin + t.minutes > p.bedMin - 30) throw badRequest('OUTSIDE_AWAKE_TIME', 'That time is outside your awake hours');
    await this.prisma.userStudyTask.update({ where: { id: t.id }, data: { date: b.date, startMin, remindedAt: null } });
    return this.mine(userId);
  }
}
