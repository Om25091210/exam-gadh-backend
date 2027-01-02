import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { badRequest, conflict, notFound } from '../../common/api-error';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';

export const redeemReferral = z.object({ code: z.string().trim().min(4).max(20) });
// no 0/O/1/I: a code read out loud or typed from a screenshot must not be ambiguous
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 7 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

@Injectable()
export class ReferralsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly clock: Clock,
  ) {}

  /** The student's own code (made on first use), what a friend earns, and how many friends joined. */
  async me(userId: string) {
    const [enabled, days] = await Promise.all([this.settings.get('referral.enabled'), this.settings.get('referral.days')]);
    let u = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
    for (let i = 0; !u.referralCode && i < 6; i++) {
      try {
        u = await this.prisma.user.update({ where: { id: userId }, data: { referralCode: newCode() }, select: { referralCode: true } });
      } catch (e) {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e; // a code collision: draw another
      }
    }
    const [made, agg, used] = await Promise.all([
      this.prisma.referral.count({ where: { referrerId: userId } }),
      this.prisma.referral.aggregate({ where: { referrerId: userId }, _sum: { rewardDays: true } }),
      this.prisma.referral.findUnique({ where: { referredId: userId }, select: { createdAt: true } }),
    ]);
    return { enabled, code: u.referralCode!, rewardDays: days, friends: made, daysEarned: agg._sum.rewardDays ?? 0, alreadyRedeemed: !!used };
  }

  /** A new student enters a friend's code: both get free days. Once per student, never their own code. */
  async redeem(userId: string, rawCode: string) {
    if (!(await this.settings.get('referral.enabled'))) throw badRequest('REFERRALS_OFF', 'Invites are not running right now');
    const code = rawCode.trim().toUpperCase();
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, name: true, createdAt: true, referralCode: true } });
    if (me.referralCode === code) throw badRequest('OWN_CODE', 'You cannot use your own code');
    if (this.clock.now().getTime() - me.createdAt.getTime() > 14 * 86_400_000) throw badRequest('TOO_LATE', 'Invite codes work only in the first 14 days after joining');
    const referrer = await this.prisma.user.findUnique({ where: { referralCode: code }, select: { id: true, deletedAt: true, status: true } });
    if (!referrer || referrer.deletedAt || referrer.status !== 'active') throw notFound('Invite code');
    const [days, maxRewards, planSetting] = await Promise.all([this.settings.get('referral.days'), this.settings.get('referral.maxRewards'), this.settings.get('referral.planId')]);
    const plan = (planSetting ? await this.prisma.plan.findFirst({ where: { id: planSetting, active: true } }) : null) ?? (await this.prisma.plan.findFirst({ where: { active: true }, orderBy: { id: 'asc' } }));
    if (!plan) throw badRequest('NO_PLAN', 'Invites are not set up yet');
    const now = this.clock.now();
    const end = new Date(now.getTime() + days * 86_400_000);
    // the referrer is only rewarded while under the cap; the new student always gets their welcome days
    const rewardReferrer = (await this.prisma.referral.count({ where: { referrerId: referrer.id } })) < maxRewards;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.referral.create({ data: { referrerId: referrer.id, referredId: userId, rewardDays: rewardReferrer ? days : 0 } });
        await tx.entitlement.create({ data: { userId, planId: plan.id, endsAt: end, source: 'referral' } });
        if (rewardReferrer) await tx.entitlement.create({ data: { userId: referrer.id, planId: plan.id, endsAt: end, source: 'referral' } });
        await tx.auditLog.create({ data: { actor: userId, action: 'referral.redeem', targetType: 'user', target: referrer.id, meta: { days, referrerRewarded: rewardReferrer } } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw conflict('ALREADY_REFERRED', 'You have already used an invite code');
      throw e;
    }
    if (rewardReferrer) await this.notifications.notify({ userId: referrer.id, kind: 'referral_reward', vars: { days: String(days), name: me.name.split(' ')[0] }, dedupeKey: `referral:${userId}`, data: { screen: 'plans' } }).catch(() => undefined);
    return { days, planId: plan.id };
  }
}
