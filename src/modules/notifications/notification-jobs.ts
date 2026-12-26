import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { istDateString, istLabel } from '../../common/ist';
import { stripMarkers } from '../../common/rich-text';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from './notifications.service';

const DAY = 86_400_000;
const BATCH = 500;

/** The 10 AM (IST) message, one per weekday: battle first, then the other things worth opening the app for. `screen` is where a tap lands. */
export const MORNING_MESSAGES: Array<{ screen: string; titleEn: string; titleHi: string; bodyEn: string; bodyHi: string }> = [
  { screen: 'battle', titleEn: '⚔️ Ready for a battle?', titleHi: '⚔️ बैटल के लिए तैयार?', bodyEn: 'Take on another aspirant in a 10-question face-off and climb the board.', bodyHi: 'दूसरे अभ्यर्थी से 10 प्रश्नों का मुकाबला करें और बोर्ड में ऊपर चढ़ें।' },
  { screen: 'planner', titleEn: '📚 Your study plan is waiting', titleHi: '📚 आपका अध्ययन प्लान इंतज़ार कर रहा है', bodyEn: "Open today's plan and finish your first block before noon.", bodyHi: 'आज का प्लान खोलें और दोपहर से पहले पहला ब्लॉक पूरा करें।' },
  { screen: 'current-affairs', titleEn: '📰 Today in Current Affairs', titleHi: '📰 आज की करंट अफेयर्स', bodyEn: "Five minutes now saves an hour later. Read today's feed.", bodyHi: 'अभी पाँच मिनट, बाद में एक घंटे की बचत। आज की फ़ीड पढ़ें।' },
  { screen: 'battle', titleEn: '🔥 Beat your best score', titleHi: '🔥 अपना सर्वश्रेष्ठ स्कोर पार करें', bodyEn: 'A quick battle is the fastest way to warm up your brain.', bodyHi: 'एक छोटा बैटल दिमाग को गर्म करने का सबसे तेज़ तरीका है।' },
  { screen: 'tests', titleEn: '📝 Take a test today', titleHi: '📝 आज एक टेस्ट दें', bodyEn: 'Pick a subject test and see where you stand.', bodyHi: 'कोई विषय टेस्ट चुनें और अपनी स्थिति देखें।' },
  { screen: 'mistakes', titleEn: '🧠 Fix yesterday’s mistakes', titleHi: '🧠 कल की गलतियाँ सुधारें', bodyEn: 'Revise your mistake log. The same question will not fool you twice.', bodyHi: 'अपनी गलतियों की सूची दोहराएँ। वही प्रश्न दोबारा नहीं फँसाएगा।' },
  { screen: 'battle', titleEn: '🏆 Weekend battle round', titleHi: '🏆 वीकेंड बैटल राउंड', bodyEn: 'Challenge a friend or a bot and see who tops the leaderboard.', bodyHi: 'किसी दोस्त या बॉट को चुनौती दें और देखें लीडरबोर्ड में कौन आगे है।' },
];

/**
 * Periodic jobs that create reminders. Every notification carries a dedupe key, so running a job twice
 * (or on two servers) never notifies a student twice.
 */
@Injectable()
export class NotificationJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(NotificationJobs.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap() {
    const every = Number(process.env.NOTIFY_JOBS_MS ?? 60_000);
    if (every > 0 && process.env.NODE_ENV !== 'test') {
      this.timer = setInterval(() => void this.runOnce().catch((e) => this.log.error(e)), every);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce() {
    const [results, expiring, live, study, quiz, morning, announcements, liveNew, testNew] = await Promise.all([this.resultsReleased(), this.plansExpiring(), this.liveSoon(), this.studyTime(), this.dailyQuizToday(), this.morningNudge(), this.announceLive(), this.announceLiveTests(), this.announceNewTests()]);
    return { results, expiring, live, study, quiz, morning, announcements, liveNew, testNew };
  }

  /** "Today's daily quiz is live" to every active student: everyone is told, only premium members may attempt it. Once per quiz date. */
  async announceDailyQuiz(date: string): Promise<number> {
    return this.notifications.notifyAll('daily_quiz', {}, `dailyquiz:${date}`, { screen: 'daily-quiz', date });
  }

  /**
   * Every announcement that is live (published, its start time reached, not expired) is sent once to the students it is for.
   * Runs every minute, so a scheduled announcement goes out the minute it starts, and one published from the admin panel within a minute.
   * The dedupe key makes a repeat harmless; only the last 3 days are looked at so old announcements are never re-sent.
   */
  async announceLive(): Promise<number> {
    const now = this.clock.now();
    const rows = await this.prisma.announcement.findMany({
      where: {
        status: 'published',
        AND: [{ OR: [{ publishAt: null }, { publishAt: { lte: now } }] }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, { OR: [{ publishAt: { gte: new Date(now.getTime() - 3 * DAY) } }, { publishAt: null, createdAt: { gte: new Date(now.getTime() - 3 * DAY) } }] }],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    let sent = 0;
    for (const a of rows) {
      const clip = (t: string, n: number) => { const x = stripMarkers(t).replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
      sent += await this.notifications.notifyAll(
        'announcement',
        { titleEn: clip(a.titleEn, 80), titleHi: clip(a.titleHi, 80), bodyEn: clip(a.bodyEn, 140), bodyHi: clip(a.bodyHi, 140) },
        `announcement:${a.id}`,
        { screen: 'announcements', announcementId: a.id },
        a.examId ? { OR: [{ targetExam: a.examId }, { targetExam: null }] } : {},
      );
    }
    return sent;
  }

  /** Safety net for quizzes that were scheduled ahead: announce the moment their day starts (and for any missed announcement). */
  async dailyQuizToday(): Promise<number> {
    const today = istDateString(this.clock.now());
    const dq = await this.prisma.dailyQuiz.findUnique({ where: { date: new Date(today) } });
    if (!dq) return 0;
    const live = await this.prisma.test.count({ where: { id: dq.testId, archived: false, publishedVersionId: { not: null } } });
    return live ? this.announceDailyQuiz(today) : 0;
  }

  /** One message to everybody at 10 AM IST (the job also catches up until noon, e.g. after a restart). */
  async morningNudge(): Promise<number> {
    const now = this.clock.now();
    const ist = new Date(now.getTime() + 5.5 * 3_600_000);
    const hour = ist.getUTCHours();
    if (hour < 10 || hour >= 12) return 0;
    const m = MORNING_MESSAGES[ist.getUTCDay()];
    const date = istDateString(now);
    return this.notifications.notifyAll('morning_nudge', { titleEn: m.titleEn, titleHi: m.titleHi, bodyEn: m.bodyEn, bodyHi: m.bodyHi }, `morning:${date}`, { screen: m.screen });
  }

  /** "Your result is ready" for tests whose release time was in the future when the student submitted. */
  async resultsReleased(): Promise<number> {
    const now = this.clock.now();
    const rows = await this.prisma.attemptResult.findMany({
      where: { version: { resultReleaseAt: { lte: now, gte: new Date(now.getTime() - 3 * DAY) } }, attempt: { status: { not: 'in_progress' } } },
      select: { attemptId: true, userId: true, submittedAt: true, version: { select: { resultReleaseAt: true, test: { select: { id: true, titleEn: true, ownerUserId: true } } } } },
      take: BATCH,
    });
    let sent = 0;
    for (const r of rows) {
      if (r.version.test.ownerUserId) continue; // personal practice sets release at once; the student is already looking
      if (r.submittedAt >= r.version.resultReleaseAt!) continue; // submitted after release: they saw the result immediately
      if (await this.notifications.notify({ userId: r.userId, kind: 'result_ready', vars: { title: r.version.test.titleEn }, dedupeKey: `result:${r.attemptId}`, data: { attemptId: r.attemptId, testId: r.version.test.id } })) sent++;
    }
    return sent;
  }

  /** "Time to study": the student's own planned blocks that start within the next 5 minutes (IST), if reminders are on. */
  async studyTime(): Promise<number> {
    const now = this.clock.now();
    const today = istDateString(now);
    const nowMin = Math.floor(((now.getTime() + 5.5 * 3_600_000) % DAY) / 60_000);
    const rows = await this.prisma.userStudyTask.findMany({
      where: { date: today, status: 'pending', startMin: { gte: nowMin - 10, lte: nowMin + 5 }, plan: { status: 'active', remindersOn: true } },
      select: { id: true, userId: true, startMin: true, minutes: true, titleEn: true, titleHi: true },
      take: BATCH,
    });
    let sent = 0;
    for (const t of rows) {
      const time = `${String(Math.floor(t.startMin / 60)).padStart(2, '0')}:${String(t.startMin % 60).padStart(2, '0')}`;
      const user = await this.prisma.user.findUnique({ where: { id: t.userId }, select: { language: true } });
      const title = user?.language === 'en' ? t.titleEn : t.titleHi;
      if (await this.notifications.notify({ userId: t.userId, kind: 'study_time', vars: { time, title, minutes: t.minutes }, dedupeKey: `study:${t.id}`, data: { taskId: t.id, screen: 'planner' } })) {
        sent++;
        await this.prisma.userStudyTask.update({ where: { id: t.id }, data: { remindedAt: now } });
      }
    }
    return sent;
  }

  /** Paid plans ending within 3 days. */
  async plansExpiring(): Promise<number> {
    const now = this.clock.now();
    const rows = await this.prisma.entitlement.findMany({ where: { revokedAt: null, endsAt: { gt: now, lte: new Date(now.getTime() + 3 * DAY) } }, include: { plan: { select: { nameEn: true } } }, take: BATCH });
    let sent = 0;
    for (const e of rows) {
      // a student who already has a later entitlement for the same plan does not need the reminder
      const later = await this.prisma.entitlement.count({ where: { userId: e.userId, planId: e.planId, revokedAt: null, endsAt: { gt: e.endsAt } } });
      if (later) continue;
      if (await this.notifications.notify({ userId: e.userId, kind: 'plan_expiring', vars: { plan: e.plan.nameEn, date: istDateString(e.endsAt) }, dedupeKey: `expiring:${e.id}`, data: { planId: e.planId } })) sent++;
    }
    return sent;
  }

  /**
   * "A live test is scheduled" to every student of that exam (students who have not chosen an exam yet are told too), once per
   * published version. Only versions published in the last 3 days that have not finished yet are looked at.
   */
  async announceLiveTests(): Promise<number> {
    const now = this.clock.now();
    const versions = await this.prisma.testVersion.findMany({
      where: { status: 'published', publishedAt: { gte: new Date(now.getTime() - 3 * DAY) }, test: { mode: 'live', archived: false, ownerUserId: null, publishedVersionId: { not: null } }, startsAt: { not: null }, AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] },
      include: { test: { select: { id: true, titleEn: true, titleHi: true, examId: true, publishedVersionId: true } } },
      take: 20,
    });
    let sent = 0;
    for (const v of versions) {
      if (v.test.publishedVersionId !== v.id) continue; // an older version of the same test
      const when = istLabel(v.startsAt!);
      sent += await this.notifications.notifyAll(
        'live_new',
        { title: v.test.titleEn, when: `${when} IST` },
        `livenew:${v.id}`,
        { screen: 'live', testId: v.test.id },
        { OR: [{ targetExam: v.test.examId }, { targetExam: null }] },
      );
    }
    return sent;
  }

  /**
   * "A new test is ready" for students of that exam when an exam special, previous-year paper, sectional, subject or topic test is
   * published for the first time. Live tests have their own message and daily quizzes theirs. One or two tests are named; a bulk
   * publish (three or more in the same half hour) becomes a single "N new tests" message instead of a flood.
   */
  async announceNewTests(): Promise<number> {
    const now = this.clock.now();
    const versions = await this.prisma.testVersion.findMany({
      where: { status: 'published', version: 1, publishedAt: { gte: new Date(now.getTime() - 30 * 60_000) }, test: { mode: 'static', archived: false, ownerUserId: null, kind: { notIn: ['daily', 'live'] }, publishedVersionId: { not: null } } },
      include: { test: { select: { id: true, titleEn: true, examId: true } } },
      orderBy: { publishedAt: 'asc' },
      take: 200,
    });
    const byExam = new Map<string, typeof versions>();
    for (const v of versions) byExam.set(v.test.examId, [...(byExam.get(v.test.examId) ?? []), v]);
    let sent = 0;
    for (const [examId, list] of byExam) {
      const audience = { OR: [{ targetExam: examId }, { targetExam: null }] };
      if (list.length <= 2) {
        for (const v of list) sent += await this.notifications.notifyAll('test_new', { title: v.test.titleEn }, `testnew:${v.id}`, { screen: 'test', testId: v.test.id }, audience);
      } else {
        const first = list[0];
        sent += await this.notifications.notifyAll('test_new', { title: `${list.length} new tests` }, `testnew:batch:${examId}:${first.id}`, { screen: 'tests' }, audience);
      }
    }
    return sent;
  }

  /** Live tests starting in the next 30 minutes, for students whose target exam matches. */
  async liveSoon(): Promise<number> {
    const now = this.clock.now();
    const versions = await this.prisma.testVersion.findMany({
      where: { status: 'published', test: { mode: 'live', archived: false, ownerUserId: null }, startsAt: { gt: now, lte: new Date(now.getTime() + 30 * 60_000) } },
      include: { test: { select: { id: true, titleEn: true, examId: true } } },
    });
    let sent = 0;
    for (const v of versions) {
      const users = await this.prisma.user.findMany({ where: { status: 'active', deletedAt: null, OR: [{ targetExam: v.test.examId }, { targetExam: null }] }, select: { id: true }, take: 5000 });
      for (const u of users) {
        if (await this.notifications.notify({ userId: u.id, kind: 'live_test', vars: { title: v.test.titleEn, time: `${istLabel(v.startsAt!)} IST` }, dedupeKey: `live:${v.id}`, data: { testId: v.test.id } })) sent++;
      }
    }
    return sent;
  }
}
