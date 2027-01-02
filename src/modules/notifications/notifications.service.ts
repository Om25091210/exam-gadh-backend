import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { notFound } from '../../common/api-error';
import { Clock } from '../../common/clock';
import { istDayStart } from '../../common/ist';
import { istDateString } from '../../common/ist';
import { pageQuery, skipTake } from '../../common/zod';
import { PrismaService } from '../../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { PushService } from './push.service';
import { DEFAULT_TEMPLATES, NotificationKind, render } from './templates';

/** Kinds that also go to the phone. study_time is a local alarm on the device already. */
const PUSHED = new Set<NotificationKind>(['result_ready', 'live_test', 'doubt_answered', 'announcement', 'plan_expiring', 'study_plan_ready', 'daily_quiz', 'morning_nudge', 'broadcast', 'live_new', 'test_new', 'ticket_reply', 'referral_reward']);

export const listQuery = z.object({ ...pageQuery, unread: z.enum(['true', 'false']).optional() });

export interface NotifyInput {
  userId: string;
  kind: NotificationKind;
  vars?: Record<string, string | number>;
  /** Same (user, key) never notifies twice, so jobs may run repeatedly or on several servers. */
  dedupeKey?: string;
  data?: Record<string, unknown>;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly settings: SettingsService,
    private readonly push: PushService,
  ) {}

  /**
   * Stores an in-app notification. Returns false when it was skipped (duplicate, or a reminder over the daily cap).
   * Push/e-mail/SMS delivery is not built yet (docs/BLOCKERS.md BL-4); the in-app inbox is the single source.
   */
  async notify(n: NotifyInput): Promise<boolean> {
    const custom = await this.prisma.notificationTemplate.findUnique({ where: { key: n.kind } });
    const t = custom ?? DEFAULT_TEMPLATES[n.kind];
    const nudge = DEFAULT_TEMPLATES[n.kind].nudge;
    const vars = n.vars ?? {};
    if (nudge && (await this.overCap(n.userId))) return false;
    try {
      await this.prisma.notification.create({
        data: {
          userId: n.userId,
          kind: n.kind,
          titleEn: render(t.titleEn, vars),
          titleHi: render(t.titleHi, vars),
          bodyEn: render(t.bodyEn, vars),
          bodyHi: render(t.bodyHi, vars),
          data: { ...(n.data ?? {}), ...(n.dedupeKey ? { dedupeKey: n.dedupeKey } : {}) } as Prisma.InputJsonValue,
          createdAt: this.clock.now(),
        },
      });
      if (PUSHED.has(n.kind)) void this.pushTo([{ userId: n.userId, titleEn: render(t.titleEn, vars), titleHi: render(t.titleHi, vars), bodyEn: render(t.bodyEn, vars), bodyHi: render(t.bodyHi, vars) }], n.kind, n.data);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return false; // already sent
      throw e;
    }
  }

  /** Same message to every active student (daily quiz, morning nudge): one inbox row each, then one push each. Safe to repeat: the dedupe key stops doubles. */
  async notifyAll(kind: NotificationKind, vars: Record<string, string | number>, dedupeKey: string, data: Record<string, unknown> = {}, audience: Prisma.UserWhereInput = {}): Promise<number> {
    const custom = await this.prisma.notificationTemplate.findUnique({ where: { key: kind } });
    const t = custom ?? DEFAULT_TEMPLATES[kind];
    const msg = { titleEn: render(t.titleEn, vars), titleHi: render(t.titleHi, vars), bodyEn: render(t.bodyEn, vars), bodyHi: render(t.bodyHi, vars) };
    const now = this.clock.now();
    let total = 0;
    for (let after: string | undefined; ; ) {
      const users = await this.prisma.user.findMany({ where: { status: 'active', ...audience }, select: { id: true }, orderBy: { id: 'asc' }, take: 500, ...(after ? { skip: 1, cursor: { id: after } } : {}) });
      if (users.length === 0) break;
      after = users[users.length - 1].id;
      const ids = users.map((u) => u.id);
      // only users who did not get it yet (so a repeat run, or a second server, sends nothing twice)
      const had = new Set((await this.prisma.$queryRaw<{ userId: string }[]>`SELECT "userId" FROM "Notification" WHERE "userId" = ANY(${ids}::uuid[]) AND "data"->>'dedupeKey' = ${dedupeKey}`).map((r) => r.userId));
      const fresh = ids.filter((id) => !had.has(id));
      if (fresh.length === 0) continue;
      const res = await this.prisma.notification.createMany({ data: fresh.map((userId) => ({ userId, kind, ...msg, data: { ...data, dedupeKey } as Prisma.InputJsonValue, createdAt: now })) });
      total += res.count;
      if (PUSHED.has(kind)) await this.pushTo(fresh.map((userId) => ({ userId, ...msg })), kind, data);
    }
    return total;
  }

  private async pushTo(items: Array<{ userId: string; titleEn: string; titleHi: string; bodyEn: string; bodyHi: string }>, kind: string, data?: Record<string, unknown>) {
    if (!this.push.enabled) return;
    const langs = new Map((await this.prisma.user.findMany({ where: { id: { in: items.map((i) => i.userId) } }, select: { id: true, language: true } })).map((u) => [u.id, u.language]));
    await this.push.sendToUsers(items.map((i) => {
      const en = langs.get(i.userId) === 'en';
      return { userId: i.userId, message: { title: en ? i.titleEn : i.titleHi, body: en ? i.bodyEn : i.bodyHi, data: { kind, ...(data ?? {}) } } };
    }));
  }

  // ------------------------------------------------------------------ phones (FCM tokens)
  async registerDevice(userId: string, token: string, platform: string) {
    // a token belongs to whoever is signed in on that phone now
    await this.prisma.deviceToken.upsert({ where: { token }, create: { userId, token, platform }, update: { userId, platform, lastSeenAt: this.clock.now() } });
  }

  async unregisterDevice(userId: string, token: string) {
    await this.prisma.deviceToken.deleteMany({ where: { userId, token } });
  }

  private async overCap(userId: string) {
    const cap = await this.settings.get('notifications.dailyCap');
    const from = istDayStart(istDateString(this.clock.now()));
    const sent = await this.prisma.notification.count({ where: { userId, createdAt: { gte: from }, kind: { in: ['live_test', 'announcement', 'plan_expiring'] } } });
    return sent >= cap;
  }

  async list(userId: string, q: z.infer<typeof listQuery>) {
    const where: Prisma.NotificationWhereInput = { userId, readAt: q.unread === 'true' ? null : undefined };
    const [items, total, unread] = await Promise.all([
      this.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q) }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return {
      items: items.map((n) => ({ id: n.id, kind: n.kind, titleEn: n.titleEn, titleHi: n.titleHi, bodyEn: n.bodyEn, bodyHi: n.bodyHi, data: n.data, read: !!n.readAt, createdAt: n.createdAt })),
      total, unread, page: q.page, pageSize: q.pageSize,
    };
  }

  async unreadCount(userId: string) {
    return { unread: await this.prisma.notification.count({ where: { userId, readAt: null } }) };
  }

  async markRead(userId: string, id: string) {
    const r = await this.prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: this.clock.now() } });
    if (r.count === 0 && !(await this.prisma.notification.findFirst({ where: { id, userId } }))) throw notFound('Notification');
  }

  async markAllRead(userId: string) {
    const r = await this.prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: this.clock.now() } });
    return { updated: r.count };
  }
}
