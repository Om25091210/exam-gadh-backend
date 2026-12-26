import { leaderboardOpensAt, liveFinishAt } from './live-window';
import { Injectable } from '@nestjs/common';
import { Prisma, TestKind } from '@prisma/client';
import { AccessService } from '../../access/access.service';
import { Clock } from '../../common/clock';
import { notFound } from '../../common/api-error';
import { PrismaService } from '../../prisma/prisma.service';

export interface CatalogFilter {
  examId?: string;
  kind?: TestKind;
  subjectCode?: string;
  topicCode?: string;
  access?: 'free' | 'paid';
  seriesId?: string;
  pyqYear?: number;
  /** title search (English or Hindi) */
  q?: string;
  /** subject-wise tests: indian_gs | cg_gs | maths | reasoning | language */
  area?: string;
  /** several kinds at once (comma separated in the URL) */
  kinds?: TestKind[];
  /** "sort" = paper / set number order; default is newest first */
  order?: 'sort' | 'new';
  page: number;
  pageSize: number;
}

@Injectable()
export class TestsCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly clock: Clock,
  ) {}

  async list(userId: string, f: CatalogFilter) {
    const where: Prisma.TestWhereInput = {
      archived: false,
      ownerUserId: null, // personal practice sets never show in the public catalog
      publishedVersionId: { not: null },
      examId: f.examId,
      kind: f.kinds?.length ? { in: f.kinds } : f.kind,
      area: f.area,
      subjectCode: f.subjectCode,
      topicCode: f.topicCode,
      access: f.access,
      pyqYear: f.pyqYear,
      ...(f.q ? { OR: [{ titleEn: { contains: f.q, mode: 'insensitive' as const } }, { titleHi: { contains: f.q } }] } : {}),
      ...(f.seriesId ? { series: { some: { seriesId: f.seriesId } } } : {}),
    };
    const [total, tests, paid] = await Promise.all([
      this.prisma.test.count({ where }),
      this.prisma.test.findMany({ where, orderBy: f.order === 'sort' ? [{ sort: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }], skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
      this.access.hasPaidAccess(userId),
    ]);
    const versionIds = tests.map((t) => t.publishedVersionId!).filter(Boolean);
    const bought = await this.access.boughtTests(userId, tests.filter((t) => t.pricePaise).map((t) => t.id));
    // Three batched queries instead of one per test (no N+1).
    const [versions, attempts, bests] = await Promise.all([
      this.prisma.testVersion.findMany({ where: { id: { in: versionIds } }, select: { id: true, durationMin: true, questionCount: true, maxScore: true, startsAt: true, endsAt: true, resultReleaseAt: true, sectionalTimers: true, attemptLimit: true } }),
      this.prisma.attempt.findMany({ where: { userId, version: { testId: { in: tests.map((t) => t.id) } } }, select: { id: true, status: true, version: { select: { testId: true } } }, orderBy: { startedAt: 'desc' } }),
      this.prisma.attemptResult.groupBy({ by: ['testVersionId'], where: { userId, testVersionId: { in: versionIds } }, _max: { score: true } }),
    ]);
    const vById = new Map(versions.map((v) => [v.id, v]));
    const best = new Map(bests.map((b) => [b.testVersionId, b._max.score]));
    const mine = new Map<string, { count: number; running?: string }>();
    for (const a of attempts) {
      const m = mine.get(a.version.testId) ?? { count: 0 };
      m.count++;
      if (a.status === 'in_progress') m.running ??= a.id;
      mine.set(a.version.testId, m);
    }
    const now = this.clock.now();
    return {
      page: f.page,
      pageSize: f.pageSize,
      total,
      items: tests.map((t) => {
        const v = vById.get(t.publishedVersionId!)!;
        const m = mine.get(t.id);
        return {
          id: t.id,
          titleEn: t.titleEn,
          titleHi: t.titleHi,
          examId: t.examId,
          kind: t.kind,
          mode: t.mode,
          access: t.access,
          subjectCode: t.subjectCode,
          topicCode: t.topicCode,
          pyqYear: t.pyqYear,
          area: t.area,
          sort: t.sort,
          durationMin: v.durationMin,
          questionCount: v.questionCount,
          maxScore: v.maxScore,
          sectionalTimers: v.sectionalTimers,
          startsAt: v.startsAt,
          endsAt: v.endsAt,
          resultReleaseAt: v.resultReleaseAt,
          live: t.mode === 'live' && (!v.endsAt || now <= v.endsAt),
          pricePaise: t.pricePaise,
          purchased: bought.has(t.id),
          locked: this.access.isLocked(t, paid, bought.has(t.id)),
          mine: { attempts: m?.count ?? 0, inProgressAttemptId: m?.running ?? null, bestScore: best.get(t.publishedVersionId!) ?? null },
        };
      }),
    };
  }

  /** Public catalog filter shared by the hub counts. */
  private publicWhere(examId?: string): Prisma.TestWhereInput {
    return { archived: false, ownerUserId: null, publishedVersionId: { not: null }, ...(examId ? { examId } : {}) };
  }

  /** The Test tab's map: how many tests sit in each box (full-length, subject-wise, live, exam special), and how many the student has tried. */
  async hub(userId: string, examId?: string) {
    const base = this.publicWhere(examId);
    const now = this.clock.now();
    const [groups, tried, live] = await Promise.all([
      this.prisma.test.groupBy({ by: ['kind', 'area', 'access'], where: base, _count: { _all: true } }),
      this.prisma.$queryRaw<Array<{ kind: string; area: string | null; n: bigint }>>`
        SELECT t.kind::text AS kind, t.area, count(DISTINCT t.id) AS n
        FROM "Attempt" a JOIN "TestVersion" v ON v.id = a."testVersionId" JOIN "Test" t ON t.id = v."testId"
        WHERE a."userId" = ${userId}::uuid AND a.status <> 'in_progress' AND t."ownerUserId" IS NULL AND t.archived = false
        GROUP BY t.kind, t.area`,
      this.prisma.test.findMany({ where: { ...base, mode: 'live' }, select: { publishedVersionId: true } }),
    ]);
    const vers = await this.prisma.testVersion.findMany({ where: { id: { in: live.map((l) => l.publishedVersionId!) } }, select: { startsAt: true, endsAt: true } });
    const count = (pred: (g: (typeof groups)[number]) => boolean) => groups.filter(pred).reduce((n, g) => n + g._count._all, 0);
    const done = (pred: (g: (typeof tried)[number]) => boolean) => tried.filter(pred).reduce((n, g) => n + Number(g.n), 0);
    const free = (pred: (g: (typeof groups)[number]) => boolean) => count((g) => pred(g) && g.access === 'free');
    const full = (kind: string) => ({ total: count((g) => g.kind === kind), free: free((g) => g.kind === kind), attempted: done((g) => g.kind === kind) });
    const AREAS = ['indian_gs', 'cg_gs', 'maths', 'reasoning', 'language'];
    const specialKinds = ['pyq', 'sectional', 'diagnostic', 'daily'];
    return {
      full: { gs: full('mock'), csat: full('csat') },
      subject: AREAS.map((area) => ({
        area,
        subjectTests: count((g) => g.kind === 'subject' && g.area === area),
        topicSets: count((g) => g.kind === 'topic' && g.area === area),
        free: free((g) => (g.kind === 'subject' || g.kind === 'topic') && g.area === area),
        attempted: done((g) => (g.kind === 'subject' || g.kind === 'topic') && g.area === area),
      })),
      live: { open: vers.filter((v) => (!v.startsAt || v.startsAt <= now) && (!v.endsAt || v.endsAt >= now)).length, upcoming: vers.filter((v) => v.startsAt && v.startsAt > now).length },
      special: { total: count((g) => specialKinds.includes(g.kind)), attempted: done((g) => specialKinds.includes(g.kind)), kinds: specialKinds.map((k) => ({ kind: k, total: count((g) => g.kind === k) })).filter((k) => k.total > 0) },
    };
  }

  /**
   * The live-test section: live tests of the student's exam as upcoming / open / just ended, each with the clock values the app
   * needs for its countdown (starts, finishes, leaderboard opens), the student's own sitting, and the server time.
   */
  async liveBoard(userId: string, examId?: string) {
    const now = this.clock.now();
    const tests = await this.prisma.test.findMany({ where: { ...this.publicWhere(examId), mode: 'live' }, select: { id: true, titleEn: true, titleHi: true, examId: true, access: true, pricePaise: true, publishedVersionId: true } });
    const versions = await this.prisma.testVersion.findMany({ where: { id: { in: tests.map((t) => t.publishedVersionId!).filter(Boolean) } }, select: { id: true, startsAt: true, endsAt: true, durationMin: true, questionCount: true, maxScore: true, resultReleaseAt: true } });
    const vById = new Map(versions.map((v) => [v.id, v]));
    const [attempts, paid] = await Promise.all([
      this.prisma.attempt.findMany({ where: { userId, testVersionId: { in: versions.map((v) => v.id) }, isRanked: true }, select: { id: true, status: true, testVersionId: true } }),
      this.access.hasPaidAccess(userId),
    ]);
    const mineBy = new Map(attempts.map((a) => [a.testVersionId, a]));
    const bought = await this.access.boughtTests(userId, tests.filter((t) => t.pricePaise).map((t) => t.id));
    const KEEP_MS = 3 * 86_400_000;
    const items = tests.flatMap((t) => {
      const v = vById.get(t.publishedVersionId!);
      if (!v) return [];
      const finishAt = liveFinishAt(v);
      const entryClosesAt = v.endsAt ?? finishAt;
      const leaderboardAt = v.resultReleaseAt ?? leaderboardOpensAt(v);
      const state = v.startsAt && v.startsAt > now ? 'upcoming' : !entryClosesAt || now <= entryClosesAt ? 'open' : 'ended';
      if (state === 'ended' && leaderboardAt && now.getTime() - leaderboardAt.getTime() > KEEP_MS) return [];
      const mine = mineBy.get(v.id);
      return [{
        id: t.id, titleEn: t.titleEn, titleHi: t.titleHi, examId: t.examId, state,
        startsAt: v.startsAt, entryClosesAt, finishAt, leaderboardAt, leaderboardOpen: !!leaderboardAt && now >= leaderboardAt,
        durationMin: v.durationMin, questionCount: v.questionCount, maxScore: v.maxScore,
        pricePaise: t.pricePaise,
        locked: this.access.isLocked(t, paid, bought.has(t.id)),
        mine: mine ? { attemptId: mine.id, submitted: mine.status !== 'in_progress' } : null,
      }];
    });
    const rank = { open: 0, upcoming: 1, ended: 2 } as const;
    items.sort((a, b) => rank[a.state as keyof typeof rank] - rank[b.state as keyof typeof rank] || (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0));
    return { serverTime: now.toISOString(), items };
  }

  /** Topics of a subject-wise area with their test sets and how many the student has done. */
  async areaTopics(userId: string, area: string, examId?: string) {
    const rows = await this.prisma.$queryRaw<Array<{ code: string; nameEn: string; nameHi: string; subjectCode: string; subjectEn: string; subjectHi: string; sets: bigint; attempted: bigint; free: bigint }>>`
      SELECT tp.code, tp."nameEn", tp."nameHi", s.code AS "subjectCode", s."nameEn" AS "subjectEn", s."nameHi" AS "subjectHi",
             count(DISTINCT t.id) AS sets, count(DISTINCT t.id) FILTER (WHERE t.access = 'free') AS free,
             count(DISTINCT t.id) FILTER (WHERE EXISTS (SELECT 1 FROM "Attempt" a JOIN "TestVersion" v ON v.id = a."testVersionId" WHERE v."testId" = t.id AND a."userId" = ${userId}::uuid AND a.status <> 'in_progress')) AS attempted
      FROM "Test" t JOIN "Topic" tp ON tp.code = t."topicCode" JOIN "Subject" s ON s.code = tp."subjectCode"
      WHERE t.kind = 'topic' AND t.area = ${area} AND t.archived = false AND t."ownerUserId" IS NULL AND t."publishedVersionId" IS NOT NULL
        AND (${examId ?? null}::text IS NULL OR t."examId" = ${examId ?? null}::text)
      GROUP BY tp.code, tp."nameEn", tp."nameHi", tp.sort, s.code, s."nameEn", s."nameHi", s.sort ORDER BY s.sort, s.code, tp.sort, tp.code`;
    return rows.map((r) => ({ topicCode: r.code, nameEn: r.nameEn, nameHi: r.nameHi, subjectCode: r.subjectCode, subjectEn: r.subjectEn, subjectHi: r.subjectHi, sets: Number(r.sets), free: Number(r.free), attempted: Number(r.attempted) }));
  }

  /** Subjects of a subject-wise area (e.g. "Ancient & Medieval Indian History"): Subject Test Papers and Topic-wise Test Sets counts. */
  async areaSubjects(userId: string, area: string, examId?: string) {
    const rows = await this.prisma.$queryRaw<Array<{ code: string; nameEn: string; nameHi: string; papers: bigint; sets: bigint; topics: bigint; free: bigint; attempted: bigint }>>`
      SELECT s.code, s."nameEn", s."nameHi",
             count(DISTINCT t.id) FILTER (WHERE t.kind = 'subject') AS papers, count(DISTINCT t.id) FILTER (WHERE t.kind = 'topic') AS sets,
             count(DISTINCT t."topicCode") FILTER (WHERE t.kind = 'topic') AS topics, count(DISTINCT t.id) FILTER (WHERE t.access = 'free') AS free,
             count(DISTINCT t.id) FILTER (WHERE EXISTS (SELECT 1 FROM "Attempt" a JOIN "TestVersion" v ON v.id = a."testVersionId" WHERE v."testId" = t.id AND a."userId" = ${userId}::uuid AND a.status <> 'in_progress')) AS attempted
      FROM "Test" t JOIN "Subject" s ON s.code = t."subjectCode"
      WHERE t.kind IN ('subject', 'topic') AND t.area = ${area} AND t.archived = false AND t."ownerUserId" IS NULL AND t."publishedVersionId" IS NOT NULL
        AND (${examId ?? null}::text IS NULL OR t."examId" = ${examId ?? null}::text)
      GROUP BY s.code, s."nameEn", s."nameHi", s.sort ORDER BY s.sort, s.code`;
    return rows.map((r) => ({ code: r.code, nameEn: r.nameEn, nameHi: r.nameHi, papers: Number(r.papers), sets: Number(r.sets), topics: Number(r.topics), free: Number(r.free), attempted: Number(r.attempted) }));
  }

  /** Search the subject-wise section: subjects and chapters (topics) by name in English or Hindi. Test titles are searched with list({ q }). */
  async search(q: string, examId?: string) {
    const term = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const [subjects, topics] = await Promise.all([
      this.prisma.$queryRaw<Array<{ code: string; nameEn: string; nameHi: string; area: string; papers: bigint; sets: bigint }>>`
        SELECT s.code, s."nameEn", s."nameHi", t.area, count(DISTINCT t.id) FILTER (WHERE t.kind = 'subject') AS papers, count(DISTINCT t.id) FILTER (WHERE t.kind = 'topic') AS sets
        FROM "Subject" s JOIN "Test" t ON t."subjectCode" = s.code
        WHERE (s."nameEn" ILIKE ${term} OR s."nameHi" ILIKE ${term}) AND t.kind IN ('subject', 'topic') AND t.area IS NOT NULL AND t.archived = false AND t."ownerUserId" IS NULL AND t."publishedVersionId" IS NOT NULL
          AND (${examId ?? null}::text IS NULL OR t."examId" = ${examId ?? null}::text)
        GROUP BY s.code, s."nameEn", s."nameHi", t.area, s.sort ORDER BY s.sort LIMIT 10`,
      this.prisma.$queryRaw<Array<{ code: string; nameEn: string; nameHi: string; area: string; subjectCode: string; subjectEn: string; subjectHi: string; sets: bigint }>>`
        SELECT tp.code, tp."nameEn", tp."nameHi", t.area, s.code AS "subjectCode", s."nameEn" AS "subjectEn", s."nameHi" AS "subjectHi", count(DISTINCT t.id) AS sets
        FROM "Topic" tp JOIN "Test" t ON t."topicCode" = tp.code JOIN "Subject" s ON s.code = tp."subjectCode"
        WHERE (tp."nameEn" ILIKE ${term} OR tp."nameHi" ILIKE ${term} OR tp.code ILIKE ${term}) AND t.kind = 'topic' AND t.area IS NOT NULL AND t.archived = false AND t."ownerUserId" IS NULL AND t."publishedVersionId" IS NOT NULL
          AND (${examId ?? null}::text IS NULL OR t."examId" = ${examId ?? null}::text)
        GROUP BY tp.code, tp."nameEn", tp."nameHi", t.area, s.code, s."nameEn", s."nameHi", tp.sort ORDER BY tp.sort LIMIT 30`,
    ]);
    return {
      subjects: subjects.map((r) => ({ code: r.code, nameEn: r.nameEn, nameHi: r.nameHi, area: r.area, papers: Number(r.papers), sets: Number(r.sets) })),
      topics: topics.map((r) => ({ topicCode: r.code, nameEn: r.nameEn, nameHi: r.nameHi, area: r.area, subjectCode: r.subjectCode, subjectEn: r.subjectEn, subjectHi: r.subjectHi, sets: Number(r.sets) })),
    };
  }

  /** Everything the instructions screen needs before a student presses Start. */
  async detail(userId: string, testId: string) {
    const test = await this.prisma.test.findFirst({ where: { id: testId, archived: false, publishedVersionId: { not: null }, OR: [{ ownerUserId: null }, { ownerUserId: userId }] } });
    if (!test) throw notFound('Test');
    const v = await this.prisma.testVersion.findUniqueOrThrow({
      where: { id: test.publishedVersionId! },
      include: { sections: { orderBy: { position: 'asc' }, include: { _count: { select: { questions: true } } } } },
    });
    const [open, attempts] = await Promise.all([
      this.access.canOpenTest(userId, test),
      this.prisma.attempt.findMany({ where: { userId, testVersionId: v.id }, orderBy: { startedAt: 'desc' }, select: { id: true, status: true, attemptNo: true, isRanked: true, startedAt: true, submittedAt: true } }),
    ]);
    return {
      id: test.id,
      titleEn: test.titleEn,
      titleHi: test.titleHi,
      examId: test.examId,
      kind: test.kind,
      mode: test.mode,
      access: test.access,
      pricePaise: test.pricePaise,
      locked: !open,
      version: v.version,
      durationMin: v.durationMin,
      questionCount: v.questionCount,
      maxScore: v.maxScore,
      scheme: { correctMarks: v.correctMarks, negativeFraction: v.negativeFraction, qualifyingPct: v.qualifyingPct, qualifyingPctReserved: v.qualifyingPctReserved, countsTowardMerit: v.countsTowardMerit },
      sectionalTimers: v.sectionalTimers,
      sections: v.sections.map((s) => ({ position: s.position, nameEn: s.nameEn, nameHi: s.nameHi, durationMin: s.durationMin, count: s._count.questions })),
      attemptLimit: v.attemptLimit,
      startsAt: v.startsAt,
      endsAt: v.endsAt,
      resultReleaseAt: v.resultReleaseAt,
      finishAt: test.mode === 'live' ? liveFinishAt(v) : null,
      leaderboardAt: test.mode === 'live' ? (v.resultReleaseAt ?? leaderboardOpensAt(v)) : null,
      instructions: { en: v.instructionsEn, hi: v.instructionsHi },
      myAttempts: attempts,
    };
  }
}
