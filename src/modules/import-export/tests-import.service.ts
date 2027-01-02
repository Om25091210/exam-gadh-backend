import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { badRequest, conflict, notFound } from '../../common/api-error';
import { code } from '../../common/zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminPrincipal } from '../admin-auth/admin-auth.types';
import { AuditService } from '../audit/audit.service';
import { publishTestVersion } from '../tests/test-publishing';
import { RowIssue } from './question-sheet';
import { mapWorkbook, normName, parseTestWorkbook, shortHash, TaxonomyResolver, titleFromFileName, WorkbookTest } from './test-workbook';

type Actor = { admin: AdminPrincipal; ip?: string };

const ONE_YEAR_MS = 365 * 86_400_000;
export const workbookOptions = z.object({
  examId: code,
  /** The Test-tab box: "sectional", "pyq", "diagnostic" are Exam Special; "mock"/"csat" are Full-length; "subject" is Subject-wise. */
  kind: z.enum(['sectional', 'pyq', 'diagnostic', 'mock', 'csat', 'subject']).default('sectional'),
  access: z.enum(['free', 'paid']).default('paid'),
  priceRupees: z.coerce.number().int().min(1).max(50000).optional(),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
  correctMarks: z.coerce.number().positive().max(100).default(2),
  negativeFraction: z.coerce.number().min(0).max(1).default(1 / 3),
  minutesPerQuestion: z.coerce.number().min(0.2).max(10).default(1.2),
  titlePrefix: z.string().trim().max(120).optional(),
});
export type WorkbookOptions = z.infer<typeof workbookOptions>;

interface StoredJob {
  options: WorkbookOptions & { startsAt: string; endsAt: string; prefix: string };
  tests: WorkbookTest[];
}

@Injectable()
export class TestsImportService {
  private readonly log = new Logger(TestsImportService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Matches the workbook's topic and subtopic names to the taxonomy; names that do not exist yet become new topics under one subject for this file. */
  private async resolver(fileKey: string, label: string) {
    const [topics, subs] = await Promise.all([this.prisma.topic.findMany({ select: { code: true, nameEn: true, nameHi: true } }), this.prisma.subtopic.findMany({ select: { code: true, topicCode: true, nameEn: true, nameHi: true } })]);
    const topicBy = new Map<string, string>();
    for (const t of topics) { topicBy.set(normName(t.nameEn), t.code); topicBy.set(normName(t.nameHi), t.code); }
    const subBy = new Map<string, string>();
    for (const s of subs) { subBy.set(`${s.topicCode}|${normName(s.nameEn)}`, s.code); subBy.set(`${s.topicCode}|${normName(s.nameHi)}`, s.code); }
    const subjectCode = `W${shortHash(fileKey)}`.toUpperCase();
    const newTopics = new Map<string, { code: string; en: string; hi: string }>();
    const newSubs = new Map<string, { code: string; topic: string; en: string; hi: string }>();
    const matched = new Set<string>();
    const api: TaxonomyResolver = {
      topic: (en, hi) => {
        const key = normName(en) || normName(hi);
        const hit = topicBy.get(normName(en)) ?? topicBy.get(normName(hi));
        if (hit) { matched.add(en); return hit; }
        let n = newTopics.get(key);
        if (!n) { n = { code: `${subjectCode}T${String(newTopics.size + 1).padStart(2, '0')}`, en: en || hi, hi: hi || en }; newTopics.set(key, n); }
        return n.code;
      },
      subtopic: (topic, en, hi) => {
        const hit = subBy.get(`${topic}|${normName(en)}`) ?? subBy.get(`${topic}|${normName(hi)}`);
        if (hit) return hit;
        const k = `${topic}|${normName(en)}`;
        let n = newSubs.get(k);
        if (!n) { n = { code: `${topic}S${String([...newSubs.values()].filter((x) => x.topic === topic).length + 1).padStart(2, '0')}`, topic, en, hi: hi || en }; newSubs.set(k, n); }
        return n.code;
      },
    };
    return { api, subjectCode, subjectLabel: label, newTopics, newSubs, matched };
  }

  /** Dry run: reads every sheet, checks every question exactly as the normal import does, and stores the result for commit. Writes nothing to the question bank. */
  async preview(a: Actor, file: { originalname: string; buffer: Buffer }, raw: unknown) {
    const opt = workbookOptions.safeParse(raw);
    if (!opt.success) throw badRequest('INVALID_OPTIONS', opt.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const exam = await this.prisma.exam.findUnique({ where: { id: opt.data.examId } });
    if (!exam) throw badRequest('UNKNOWN_EXAM', 'Exam does not exist');
    if (opt.data.access === 'free' && opt.data.priceRupees) throw badRequest('INVALID_OPTIONS', 'A free test cannot have a price');
    let parsed;
    try {
      if (!file.originalname.toLowerCase().endsWith('.xlsx')) throw new Error('a test workbook must be an .xlsx file');
      parsed = await parseTestWorkbook(file.buffer);
    } catch (e) {
      throw badRequest('UNREADABLE_FILE', e instanceof Error ? e.message : 'The file could not be read');
    }
    if (parsed.tests.length === 0) throw badRequest('EMPTY_FILE', 'No sheet with questions was found');
    const prefix = opt.data.titlePrefix || titleFromFileName(file.originalname);
    const startsAt = opt.data.startsAt ?? new Date();
    const endsAt = opt.data.endsAt ?? new Date(startsAt.getTime() + ONE_YEAR_MS);
    if (endsAt <= startsAt) throw badRequest('INVALID_OPTIONS', 'The end date must be after the start date');

    const tax = await this.resolver(`${prefix}|${exam.id}`, prefix);
    const { questions, issues } = mapWorkbook(parsed.tests, tax.api, exam.id);
    const all: RowIssue[] = [...parsed.problems, ...issues];
    const titles = new Set(
      (await this.prisma.test.findMany({ where: { examId: exam.id, titleEn: { in: parsed.tests.map((t) => `${prefix} · ${t.code}`) } }, select: { titleEn: true } })).map((t) => t.titleEn),
    );
    const failedSheets = new Set(issues.map((i) => i.field));
    const okTests = parsed.tests.filter((t) => !failedSheets.has(t.sheet));
    const toCreate = okTests.filter((t) => !titles.has(`${prefix} · ${t.code}`));
    const options = { ...opt.data, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), prefix };
    const totalQuestions = [...questions.values()].reduce((n, l) => n + l.length, 0);
    const job = await this.prisma.importJob.create({
      data: { adminId: a.admin.id, kind: 'tests', fileName: file.originalname.slice(0, 200), status: 'dry_run', rowsTotal: parsed.tests.reduce((n, t) => n + t.rows.length, 0), rowsOk: totalQuestions, rowsFailed: issues.length, errors: all as unknown as Prisma.InputJsonValue, rows: { options, tests: parsed.tests } as unknown as Prisma.InputJsonValue },
    });
    await this.audit.log({ actorType: 'admin', actor: a.admin.id, action: 'import.tests_previewed', targetType: 'import', target: job.id, meta: { fileName: file.originalname, sheets: parsed.tests.length, questions: totalQuestions, issues: issues.length }, ip: a.ip });
    return {
      jobId: job.id,
      status: job.status,
      titlePrefix: prefix,
      sheets: parsed.tests.length,
      testsToCreate: toCreate.length,
      testsAlreadyThere: okTests.length - toCreate.length,
      sheetsWithErrors: failedSheets.size,
      questions: totalQuestions,
      window: { startsAt, endsAt },
      topics: { matched: tax.matched.size, created: tax.newTopics.size, createdNames: [...tax.newTopics.values()].map((t) => t.en).slice(0, 40), subtopicsCreated: tax.newSubs.size },
      errors: all.slice(0, 200),
      errorsTruncated: all.length > 200,
      sample: toCreate.slice(0, 8).map((t) => ({ titleEn: `${prefix} · ${t.code}`, titleHi: `${prefix} · ${t.nameHi ?? t.code}`, questions: questions.get(t.sheet)?.length ?? 0 })),
    };
  }

  /** Starts the import in the background (a year of tests is ~100 sheets); the job's `progress` shows how far it is. */
  async commit(a: Actor, jobId: string, skipInvalid: boolean) {
    const job = await this.prisma.importJob.findUnique({ where: { id: jobId } });
    if (!job || job.adminId !== a.admin.id || job.kind !== 'tests') throw notFound('Import job');
    if (job.status !== 'dry_run') throw conflict('ALREADY_COMMITTED', `This import is already ${job.status}`);
    if (job.rowsFailed > 0 && !skipInvalid) throw conflict('HAS_ERRORS', `${job.rowsFailed} problem(s) were found. Fix the file, or import only the valid sheets with skipInvalid=true`, { rowsFailed: job.rowsFailed });
    const claimed = await this.prisma.importJob.updateMany({ where: { id: jobId, status: 'dry_run' }, data: { status: 'committing', progress: { done: 0, total: 0, created: 0, skipped: 0 } } });
    if (claimed.count !== 1) throw conflict('ALREADY_COMMITTED', 'This import is already running or finished');
    const run = this.run(a, jobId).catch(async (e) => {
      this.log.error(`tests import ${jobId} failed: ${(e as Error).message}`);
      await this.prisma.importJob.update({ where: { id: jobId }, data: { status: 'failed', errors: [{ row: 0, message: (e as Error).message }] as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    });
    if (process.env.NODE_ENV === 'test') await run;
    return { jobId, status: 'committing' };
  }

  private async run(a: Actor, jobId: string) {
    const job = await this.prisma.importJob.findUniqueOrThrow({ where: { id: jobId } });
    const stored = job.rows as unknown as StoredJob;
    const o = stored.options;
    const tax = await this.resolver(`${o.prefix}|${o.examId}`, o.prefix);
    const { questions, issues } = mapWorkbook(stored.tests, tax.api, o.examId);
    const bad = new Set(issues.map((i) => i.field));
    const tests = stored.tests.filter((t) => !bad.has(t.sheet));

    // taxonomy: one subject for this file, plus the topics and subtopics that did not exist yet
    if (tax.newTopics.size) {
      await this.prisma.subject.upsert({ where: { code: tax.subjectCode }, create: { code: tax.subjectCode, nameEn: o.prefix, nameHi: o.prefix, sort: 900 }, update: {} });
      for (const [i, t] of [...tax.newTopics.values()].entries()) await this.prisma.topic.upsert({ where: { code: t.code }, create: { code: t.code, subjectCode: tax.subjectCode, nameEn: t.en, nameHi: t.hi, sort: i }, update: {} });
    }
    if (tax.newSubs.size) await this.prisma.subtopic.createMany({ data: [...tax.newSubs.values()].map((s, i) => ({ code: s.code, topicCode: s.topic, nameEn: s.en, nameHi: s.hi, sort: i })), skipDuplicates: true });

    let done = 0, created = 0, skipped = 0;
    const startsAt = new Date(o.startsAt);
    const endsAt = new Date(o.endsAt);
    for (const [n, t] of tests.entries()) {
      const titleEn = `${o.prefix} · ${t.code}`;
      done++;
      if (await this.prisma.test.findFirst({ where: { examId: o.examId, titleEn }, select: { id: true } })) {
        skipped++;
      } else {
        const list = questions.get(t.sheet) ?? [];
        await this.prisma.$transaction(async (tx) => {
          const hashes = [...new Set(list.map((q) => q.prepared.data.contentHash))];
          const have = new Map((await tx.question.findMany({ where: { contentHash: { in: hashes } }, select: { id: true, contentHash: true } })).map((q) => [q.contentHash, q.id]));
          const ids: string[] = [];
          const fresh: Array<{ id: string; d: (typeof list)[number]['prepared']['data'] }> = [];
          for (const q of list) {
            let id = have.get(q.prepared.data.contentHash);
            if (!id) { id = randomUUID(); have.set(q.prepared.data.contentHash, id); fresh.push({ id, d: q.prepared.data }); }
            if (!ids.includes(id)) ids.push(id);
          }
          if (fresh.length) {
            await tx.question.createMany({ data: fresh.map(({ id, d }) => ({ ...d, id, body: d.body as unknown as Prisma.InputJsonValue, status: 'published' as const, createdById: a.admin.id })) });
            await tx.questionVersion.createMany({ data: fresh.map(({ id, d }) => ({ questionId: id, version: 1, body: d.body as unknown as Prisma.InputJsonValue, answer: d.answer, changedBy: a.admin.id })) });
          }
          const test = await tx.test.create({ data: { examId: o.examId, titleEn, titleHi: `${o.prefix} · ${t.nameHi ?? t.code}`, kind: o.kind, mode: 'static', access: o.access, pricePaise: o.access === 'paid' && o.priceRupees ? o.priceRupees * 100 : null, sort: n + 1, createdById: a.admin.id } });
          const v = await tx.testVersion.create({ data: { testId: test.id, version: 1, durationMin: Math.max(5, Math.round(ids.length * o.minutesPerQuestion)), correctMarks: o.correctMarks, negativeFraction: o.negativeFraction, countsTowardMerit: true, shuffleQuestions: true, sectionalTimers: false, startsAt, endsAt } });
          await tx.testVersionQuestion.createMany({ data: ids.map((questionId, position) => ({ versionId: v.id, position, questionId, questionVersion: 1 })) });
          await publishTestVersion(tx, v.id, { requireBothLanguages: false, publishedById: a.admin.id });
        }, { timeout: 120_000, maxWait: 30_000 });
        created++;
      }
      await this.prisma.importJob.update({ where: { id: jobId }, data: { progress: { done, total: tests.length, created, skipped } } });
    }
    await this.prisma.importJob.update({ where: { id: jobId }, data: { status: 'committed', committedAt: new Date(), rows: [], progress: { done, total: tests.length, created, skipped } } });
    await this.audit.log({ actorType: 'admin', actor: a.admin.id, action: 'import.tests_committed', targetType: 'import', target: jobId, meta: { created, skipped, prefix: o.prefix }, ip: a.ip });
  }
}
