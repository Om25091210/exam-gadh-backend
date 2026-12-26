import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ApiError, notFound } from '../../common/api-error';
import { Clock } from '../../common/clock';
import { pageQuery } from '../../common/zod';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from './mail.service';

export const CATEGORIES = ['payment', 'account', 'test', 'content', 'app', 'other'] as const;
const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const createTicket = z.object({ category: z.enum(CATEGORIES), subject: text(120, 3), message: text(2000, 10) });
export const adminTicketsQuery = z.object({ ...pageQuery, status: z.enum(['open', 'in_progress', 'resolved', 'active']).optional() });
export const ticketReply = z.object({ reply: text(2000).optional(), status: z.enum(['open', 'in_progress', 'resolved']).optional() }).refine((v) => v.reply || v.status, { message: 'Write a reply or change the status' });

const HOUR = 3_600_000;
/** An open ticket older than this is flagged "overdue" so it is dealt with first. */
export const OVERDUE_HOURS = 24;
const MAX_OPEN = 5;
const MAX_PER_DAY = 10;

@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(userId: string, b: z.infer<typeof createTicket>) {
    const now = this.clock.now();
    const [open, today, user] = await Promise.all([
      this.prisma.supportTicket.count({ where: { userId, status: { not: 'resolved' } } }),
      this.prisma.supportTicket.count({ where: { userId, createdAt: { gte: new Date(now.getTime() - 24 * HOUR) } } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } }),
    ]);
    if (open >= MAX_OPEN) throw new ApiError(429, 'TICKET_LIMIT', 'Please wait for your earlier requests to be answered first');
    if (today >= MAX_PER_DAY) throw new ApiError(429, 'TICKET_LIMIT', 'Too many requests today');
    const t = await this.prisma.supportTicket.create({ data: { userId, category: b.category, subject: b.subject, message: b.message, createdAt: now } });
    // the team is e-mailed; the student can answer-reach by replying (reply-to = the student's e-mail)
    void this.mail.send(
      this.mail.supportTo,
      `[ExamGadh Help] ${b.category.toUpperCase()}: ${b.subject}`,
      `New help request #${t.id.slice(0, 8)}\n\nFrom: ${user?.name ?? '—'} <${user?.email ?? '—'}>\nCategory: ${b.category}\nSubject: ${b.subject}\n\n${b.message}\n\nOpen it in the admin panel under Help requests to answer.`,
      user?.email ?? undefined,
    );
    return this.view(t);
  }

  private view(t: { id: string; category: string; subject: string; message: string; status: string; adminReply: string | null; repliedAt: Date | null; createdAt: Date }) {
    return { id: t.id, category: t.category, subject: t.subject, message: t.message, status: t.status, reply: t.adminReply, repliedAt: t.repliedAt, createdAt: t.createdAt };
  }

  async mine(userId: string) {
    const rows = await this.prisma.supportTicket.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return { items: rows.map((r) => this.view(r)) };
  }

  async getMine(userId: string, id: string) {
    const t = await this.prisma.supportTicket.findFirst({ where: { id, userId } });
    if (!t) throw notFound('Request');
    return this.view(t);
  }

  // ---------------------------------------------------------------- admin
  async adminList(q: z.infer<typeof adminTicketsQuery>) {
    const now = this.clock.now();
    const where: Prisma.SupportTicketWhereInput = q.status === 'active' || !q.status ? (q.status === 'active' ? { status: { not: 'resolved' } } : {}) : { status: q.status };
    const [total, rows, openCount, overdue] = await Promise.all([
      this.prisma.supportTicket.count({ where }),
      // unresolved first (oldest first: they have waited longest), resolved after, newest first
      this.prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupportTicket" WHERE ${q.status === 'active' ? Prisma.sql`status <> 'resolved'` : q.status ? Prisma.sql`status = ${q.status}` : Prisma.sql`TRUE`} ORDER BY (status = 'resolved'), CASE WHEN status = 'resolved' THEN NULL ELSE "createdAt" END ASC, "createdAt" DESC LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`,
      this.prisma.supportTicket.count({ where: { status: { not: 'resolved' } } }),
      this.prisma.supportTicket.count({ where: { status: { not: 'resolved' }, createdAt: { lt: new Date(now.getTime() - OVERDUE_HOURS * HOUR) } } }),
    ]);
    const full = await this.prisma.supportTicket.findMany({ where: { id: { in: rows.map((r) => r.id) } }, include: { user: { select: { id: true, name: true, email: true } } } });
    const byId = new Map(full.map((f) => [f.id, f]));
    return {
      page: q.page, pageSize: q.pageSize, total, unresolved: openCount, overdue,
      items: rows.map((r) => byId.get(r.id)!).map((t) => ({
        ...this.view(t),
        user: t.user,
        overdue: t.status !== 'resolved' && now.getTime() - t.createdAt.getTime() > OVERDUE_HOURS * HOUR,
        waitingHours: t.status === 'resolved' ? null : Math.floor((now.getTime() - t.createdAt.getTime()) / HOUR),
      })),
    };
  }

  async adminReply(adminId: string, id: string, b: z.infer<typeof ticketReply>) {
    const t = await this.prisma.supportTicket.findUnique({ where: { id } });
    if (!t) throw notFound('Request');
    const now = this.clock.now();
    const status = b.status ?? (b.reply ? 'resolved' : t.status);
    const upd = await this.prisma.supportTicket.update({
      where: { id },
      data: { status, ...(b.reply ? { adminReply: b.reply, repliedAt: now } : {}), resolvedAt: status === 'resolved' ? now : null },
    });
    if (b.reply) await this.notifications.notify({ userId: t.userId, kind: 'ticket_reply', vars: { subject: t.subject }, dedupeKey: `ticket:${id}:${now.getTime()}`, data: { screen: 'help', ticketId: id } });
    return this.view(upd);
  }

  /** Counts for the admin dashboard badge. */
  async counts() {
    const now = this.clock.now();
    const [unresolved, overdue] = await Promise.all([
      this.prisma.supportTicket.count({ where: { status: { not: 'resolved' } } }),
      this.prisma.supportTicket.count({ where: { status: { not: 'resolved' }, createdAt: { lt: new Date(now.getTime() - OVERDUE_HOURS * HOUR) } } }),
    ]);
    return { unresolved, overdue };
  }
}

