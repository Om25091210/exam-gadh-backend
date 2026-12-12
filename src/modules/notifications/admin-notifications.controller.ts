import { Body, Get, HttpCode, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { badRequest, notFound } from '../../common/api-error';
import { zod } from '../../common/zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminRequest } from '../admin-auth/admin-auth.types';
import { AdminController, RequirePermission } from '../admin-auth/admin.decorators';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from './notifications.service';
import { PushService } from './push.service';

const text = (max: number) => z.string().trim().min(1).max(max);
export const sendBody = z.object({
  titleEn: text(80),
  titleHi: text(80),
  bodyEn: text(300),
  bodyHi: text(300),
  audience: z.enum(['all', 'premium', 'free', 'user']),
  /** the student's e-mail, for audience "user" */
  email: z.string().trim().toLowerCase().email().optional(),
  /** where a tap lands in the app */
  screen: z.enum(['home', 'battle', 'planner', 'tests', 'notes', 'current-affairs', 'daily-quiz', 'plans', 'notifications']).optional(),
}).superRefine((b, c) => { if (b.audience === 'user' && !b.email) c.addIssue({ code: 'custom', path: ['email'], message: 'Enter the student\'s e-mail' }); });

/** The admin panel's Notifications tab: send a message to everyone, to premium or free students, or to one student; see what was sent. */
@AdminController('notifications')
export class AdminNotificationsController {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService, private readonly push: PushService, private readonly audit: AuditService) {}

  @Post('send')
  @HttpCode(201)
  @RequirePermission('announcements:write')
  async send(@Req() r: AdminRequest, @Body(zod(sendBody)) b: z.infer<typeof sendBody>) {
    const now = new Date();
    const active = { revokedAt: null, endsAt: { gt: now } };
    const bc = await this.prisma.notificationBroadcast.create({ data: { titleEn: b.titleEn, titleHi: b.titleHi, bodyEn: b.bodyEn, bodyHi: b.bodyHi, audience: b.audience, target: b.audience === 'user' ? b.email : null, screen: b.screen ?? null, sentBy: r.admin.email ?? r.admin.id } });
    const vars = { titleEn: b.titleEn, titleHi: b.titleHi, bodyEn: b.bodyEn, bodyHi: b.bodyHi };
    const data = { screen: b.screen ?? 'notifications', broadcastId: bc.id };
    let recipients: number;
    if (b.audience === 'user') {
      const u = await this.prisma.user.findUnique({ where: { email: b.email! }, select: { id: true } });
      if (!u) {
        await this.prisma.notificationBroadcast.delete({ where: { id: bc.id } });
        throw notFound('Student with that e-mail');
      }
      recipients = (await this.notifications.notify({ userId: u.id, kind: 'broadcast', vars, dedupeKey: `broadcast:${bc.id}`, data })) ? 1 : 0;
    } else {
      const audience = b.audience === 'premium' ? { entitlements: { some: active } } : b.audience === 'free' ? { entitlements: { none: active } } : {};
      recipients = await this.notifications.notifyAll('broadcast', vars, `broadcast:${bc.id}`, data, audience);
    }
    if (recipients === 0 && b.audience !== 'user') throw badRequest('NO_RECIPIENTS', 'No student matches this audience');
    await this.prisma.notificationBroadcast.update({ where: { id: bc.id }, data: { recipients } });
    await this.audit.log({ actorType: 'admin', actor: r.admin.id, action: 'notification.broadcast', targetType: 'broadcast', target: bc.id, after: { audience: b.audience, recipients, titleEn: b.titleEn }, ip: r.ip });
    return { id: bc.id, recipients };
  }

  @Get()
  @RequirePermission('announcements:write')
  async list() {
    const [items, devices, users] = await Promise.all([
      this.prisma.notificationBroadcast.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }),
      this.prisma.deviceToken.groupBy({ by: ['userId'] }).then((g) => g.length),
      this.prisma.user.count({ where: { status: 'active' } }),
    ]);
    return { items, pushConfigured: this.push.enabled, devices, users };
  }
}
