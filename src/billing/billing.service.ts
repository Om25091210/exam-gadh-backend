import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ENV, Env } from '../config/env';
import { ApiError, badRequest, conflict, notFound } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentGateway } from './razorpay.gateway';

const hmacHex = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');
const safeEqHex = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const addMonths = (from: Date, months: number) => {
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
};

export interface CapturedPayment {
  id: string;
  order_id: string;
  amount: number;
  method?: string;
}

@Injectable()
export class BillingService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(BillingService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: PaymentGateway,
    @Inject(ENV) private readonly env: Env,
  ) {
    this.log.log(`Razorpay mode: ${env.razorpayMode} (webhook signature ${env.webhookEnabled ? 'enabled' : 'DISABLED: set RAZORPAY_WEBHOOK_SECRET'})`);
  }

  /** Orders, confirmations and webhooks all stop unless real credentials are configured: no signature is ever checked against a placeholder key. */
  onApplicationBootstrap() {
    // Safety net for payments whose confirmation never reached us (UPI apps often leave the checkout page before it can report back,
    // and the webhook may be off): every few minutes ask Razorpay about recent unpaid orders and credit the ones that were paid.
    const every = Number(process.env.BILLING_SYNC_MS ?? 120_000);
    if (every > 0 && process.env.NODE_ENV !== 'test' && this.env.paymentsEnabled) {
      this.timer = setInterval(() => void this.syncPending().catch((e) => this.log.error(e)), every);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Credits orders that Razorpay shows as paid but that we still hold as "created". Idempotent (same path as verify/webhook).
   * With a userId: only that student's recent orders (called by the app after checkout). Without: everyone's, for the background job.
   */
  async syncPending(userId?: string): Promise<number> {
    this.requirePayments();
    const orders = await this.prisma.order.findMany({
      where: { status: { in: [OrderStatus.created, OrderStatus.failed] }, ...(userId ? { userId } : {}), createdAt: { gte: new Date(Date.now() - (userId ? 14 : 7) * 86_400_000) }, razorpayOrderId: { not: { startsWith: 'pending_' } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    let credited = 0;
    for (const o of orders) {
      try {
        // a UPI retry can succeed after an earlier attempt on the same order failed, so failed orders are checked too
        const paid = (await this.gateway.orderPayments(o.razorpayOrderId)).find((p) => p.status === 'captured');
        if (!paid) continue;
        this.log.warn(`order ${o.id}: payment ${paid.id} was captured but never confirmed to us; crediting it now`);
        await this.markPaid({ id: paid.id, order_id: o.razorpayOrderId, amount: paid.amountPaise, method: paid.method });
        credited++;
      } catch (e) {
        this.log.warn(`sync of order ${o.id} failed: ${(e as Error).message}`);
      }
    }
    return credited;
  }

  private requirePayments() {
    if (!this.env.paymentsEnabled) throw new ApiError(503, 'PAYMENTS_UNAVAILABLE', 'Payments are not configured');
  }

  async plans() {
    const plans = await this.prisma.plan.findMany({ where: { active: true }, include: { exams: true }, orderBy: { id: 'asc' } });
    return plans.map((p) => ({
      id: p.id,
      nameEn: p.nameEn,
      nameHi: p.nameHi,
      prices: p.prices,
      trialDays: p.trialDays,
      topTier: p.topTier,
      examIds: p.exams.map((e) => e.examId),
    }));
  }

  async createOrder(userId: string, planId: string, months: number) {
    this.requirePayments();
    const plan = await this.prisma.plan.findFirst({ where: { id: planId, active: true } });
    if (!plan) throw notFound('Plan');
    const price = (plan.prices as Record<string, number>)[String(months)];
    if (!price) throw badRequest('INVALID_DURATION', `Plan ${planId} is not sold for ${months} months`);
    const amountPaise = Math.round(price * 100);

    const order = await this.prisma.order.create({
      data: { userId, planId, months, amountPaise, razorpayOrderId: `pending_${crypto.randomUUID()}` },
    });
    try {
      const g = await this.gateway.createOrder({
        amountPaise,
        receipt: order.id.slice(0, 40),
        notes: { orderId: order.id, userId, planId, months: String(months) },
      });
      await this.prisma.order.update({ where: { id: order.id }, data: { razorpayOrderId: g.id } });
      return { orderId: order.id, razorpayOrderId: g.id, amountPaise, currency: 'INR', keyId: this.gateway.keyId };
    } catch (e) {
      await this.prisma.order.update({ where: { id: order.id }, data: { status: OrderStatus.failed } });
      throw e;
    }
  }

  /** Buys one test (pay-per-test): the amount is the test's own price, never anything the client sends. */
  async createTestOrder(userId: string, testId: string) {
    this.requirePayments();
    const test = await this.prisma.test.findFirst({ where: { id: testId, archived: false, ownerUserId: null, publishedVersionId: { not: null } } });
    if (!test) throw notFound('Test');
    if (!test.pricePaise) throw badRequest('NOT_FOR_SALE', 'This test is not sold separately');
    if (await this.prisma.testPurchase.findUnique({ where: { userId_testId: { userId, testId } } })) throw conflict('ALREADY_PURCHASED', 'You already own this test');
    const amountPaise = test.pricePaise;
    const order = await this.prisma.order.create({ data: { userId, testId, amountPaise, razorpayOrderId: `pending_${crypto.randomUUID()}` } });
    try {
      const g = await this.gateway.createOrder({ amountPaise, receipt: order.id.slice(0, 40), notes: { orderId: order.id, userId, testId } });
      await this.prisma.order.update({ where: { id: order.id }, data: { razorpayOrderId: g.id } });
      return { orderId: order.id, razorpayOrderId: g.id, amountPaise, currency: 'INR', keyId: this.gateway.keyId };
    } catch (e) {
      await this.prisma.order.update({ where: { id: order.id }, data: { status: OrderStatus.failed } });
      throw e;
    }
  }

  /** Client-side confirmation: a valid signature proves Razorpay captured this payment for this order. */
  async verify(userId: string, orderId: string, paymentId: string, signature: string) {
    this.requirePayments();
    const order = await this.prisma.order.findFirst({ where: { razorpayOrderId: orderId, userId } });
    if (!order) throw notFound('Order');
    const expected = hmacHex(this.env.razorpayKeySecret, `${orderId}|${paymentId}`);
    if (!safeEqHex(expected, signature)) throw badRequest('INVALID_SIGNATURE', 'Payment signature mismatch');
    await this.markPaid({ id: paymentId, order_id: orderId, amount: order.amountPaise });
    return this.entitlements(userId);
  }

  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
    if (!this.env.webhookEnabled) throw new ApiError(503, 'WEBHOOK_UNAVAILABLE', 'Webhook is not configured');
    if (!rawBody || !signature) throw badRequest('INVALID_SIGNATURE', 'Missing signature');
    const expected = hmacHex(this.env.razorpayWebhookSecret, rawBody);
    if (!safeEqHex(expected, signature)) {
      throw badRequest('INVALID_SIGNATURE', 'Webhook signature mismatch');
    }
    let event: {
      event: string;
      payload?: { payment?: { entity?: CapturedPayment & { error_description?: string } }; refund?: { entity?: { id: string; payment_id: string; amount: number } } };
    };
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw badRequest('INVALID_BODY', 'Webhook body is not JSON');
    }
    const payment = event.payload?.payment?.entity;
    try {
      switch (event.event) {
        case 'payment.captured':
        case 'order.paid':
          if (payment) await this.markPaid(payment, event);
          break;
        case 'payment.failed':
          if (payment) await this.markFailed(payment, event);
          break;
        case 'refund.processed':
        case 'refund.created': {
          const r = event.payload?.refund?.entity;
          if (r && event.event === 'refund.processed') await this.markRefunded(r);
          break;
        }
        default:
          this.log.debug(`ignored webhook event ${event.event}`);
      }
    } catch (e) {
      // The signature is valid, so Razorpay must get a 200: a 4xx/5xx makes it retry the same event for a day.
      // Real trouble (an amount that does not match) is kept in the audit log for the admin to look at.
      this.log.error(`webhook ${event.event} could not be applied: ${(e as Error).message}`);
      if (e instanceof ApiError && e.getStatus() < 500) {
        await this.prisma.auditLog.create({ data: { actor: 'system', actorType: 'system', action: 'payment.webhook_rejected', targetType: 'payment', target: payment?.id ?? null, meta: { event: event.event, code: (e as ApiError).code, orderId: payment?.order_id ?? null } } }).catch(() => undefined);
      } else {
        throw e; // a database outage etc.: let Razorpay retry later
      }
    }
    return { received: true };
  }

  /** Idempotent: the unique Payment.razorpayPaymentId makes verify + webhook race-safe. */
  async markPaid(p: CapturedPayment, rawEvent?: unknown) {
    const order = await this.prisma.order.findUnique({ where: { razorpayOrderId: p.order_id } });
    if (!order) {
      this.log.warn(`payment ${p.id} for unknown order ${p.order_id}`);
      return;
    }
    if (p.amount !== order.amountPaise) {
      this.log.error(`amount mismatch for order ${order.id}: got ${p.amount}, expected ${order.amountPaise}`);
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order');
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.payment.create({
          data: {
            orderId: order.id,
            razorpayPaymentId: p.id,
            amountPaise: p.amount,
            method: p.method,
            status: 'captured',
            rawEvent: (rawEvent ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        });
        await tx.order.update({ where: { id: order.id }, data: { status: OrderStatus.paid } });
        const now = new Date();
        if (order.testId) {
          // one test bought on its own: it is theirs from now on
          await tx.testPurchase.upsert({ where: { userId_testId: { userId: order.userId, testId: order.testId } }, create: { userId: order.userId, testId: order.testId, orderId: order.id, amountPaise: order.amountPaise }, update: {} });
        } else if (order.planId) {
        // Renewals stack: start from the end of the current entitlement for the same plan.
        const current = await tx.entitlement.findFirst({
          where: { userId: order.userId, planId: order.planId, revokedAt: null, endsAt: { gt: now } },
          orderBy: { endsAt: 'desc' },
        });
        const startsAt = current?.endsAt ?? now;
        await tx.entitlement.create({
          data: {
            userId: order.userId,
            planId: order.planId,
            startsAt: current ? now : startsAt,
            endsAt: addMonths(startsAt, order.months),
            source: 'payment',
            orderId: order.id,
          },
        });
        }
        const [{ n: seq }] = await tx.$queryRaw<Array<{ n: bigint }>>`SELECT nextval('invoice_number_seq') AS n`;
        await tx.invoice.create({ data: { orderId: order.id, number: `EG-${now.getUTCFullYear()}-${String(seq).padStart(6, '0')}` } });
        await tx.auditLog.create({ data: { actor: 'system', actorType: 'system', action: 'payment.captured', targetType: 'order', target: order.id, meta: { paymentId: p.id } } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return; // already processed
      throw e;
    }
  }

  private async markFailed(p: CapturedPayment, rawEvent: unknown) {
    const order = await this.prisma.order.findUnique({ where: { razorpayOrderId: p.order_id } });
    if (!order || order.status === OrderStatus.paid) return;
    await this.prisma.payment
      .create({
        data: {
          orderId: order.id,
          razorpayPaymentId: p.id,
          amountPaise: p.amount,
          method: p.method,
          status: 'failed',
          rawEvent: rawEvent as Prisma.InputJsonValue,
        },
      })
      .catch(() => undefined);
    await this.prisma.order.update({ where: { id: order.id }, data: { status: OrderStatus.failed } });
  }

  /** A refund made in the Razorpay dashboard (or by the admin panel): record it and end the access when the whole payment came back. */
  private async markRefunded(r: { id: string; payment_id: string; amount: number }) {
    const pay = await this.prisma.payment.findUnique({ where: { razorpayPaymentId: r.payment_id }, include: { order: { include: { entitlement: true } } } });
    if (!pay) return;
    const known = await this.prisma.payment.findUnique({ where: { razorpayPaymentId: r.id } });
    await this.prisma.$transaction(async (tx) => {
      if (!known) await tx.payment.create({ data: { orderId: pay.orderId, razorpayPaymentId: r.id, amountPaise: r.amount, status: 'refunded', rawEvent: { via: 'webhook', paymentId: r.payment_id } } });
      const refunded = (await tx.payment.findMany({ where: { orderId: pay.orderId, status: 'refunded' } })).reduce((n, x) => n + x.amountPaise, 0);
      if (refunded >= pay.amountPaise && pay.order.status !== OrderStatus.refunded) {
        await tx.order.update({ where: { id: pay.orderId }, data: { status: OrderStatus.refunded } });
        if (pay.order.entitlement && !pay.order.entitlement.revokedAt) await tx.entitlement.update({ where: { id: pay.order.entitlement.id }, data: { revokedAt: new Date() } });
        await tx.testPurchase.deleteMany({ where: { orderId: pay.orderId } });
        await tx.auditLog.create({ data: { actor: 'system', actorType: 'system', action: 'order.refunded', targetType: 'order', target: pay.orderId, meta: { via: 'webhook', refundId: r.id } } });
      }
    }).catch((e) => { if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e; });
  }

  /**
   * The truth about ONE order, for the payment result page. Paid only when our database says so, after asking Razorpay
   * directly if it still shows unpaid here (covers UPI apps that never report back and a late webhook).
   */
  async orderStatus(userId: string, orderId: string) {
    let o = await this.prisma.order.findFirst({ where: { id: orderId, userId } });
    if (!o) throw notFound('Order');
    if ((o.status === OrderStatus.created || o.status === OrderStatus.failed) && this.env.paymentsEnabled && !o.razorpayOrderId.startsWith('pending_')) {
      try {
        const list = await this.gateway.orderPayments(o.razorpayOrderId);
        const paid = list.find((p) => p.status === 'captured');
        if (paid) {
          await this.markPaid({ id: paid.id, order_id: o.razorpayOrderId, amount: paid.amountPaise, method: paid.method });
          o = await this.prisma.order.findUniqueOrThrow({ where: { id: o.id } });
        }
      } catch (e) {
        this.log.warn(`status check of order ${o.id} failed: ${(e as Error).message}`);
      }
    }
    const invoice = o.status === OrderStatus.paid ? await this.prisma.invoice.findUnique({ where: { orderId: o.id } }) : null;
    return { orderId: o.id, kind: o.testId ? 'test' : 'plan', status: o.status, paid: o.status === OrderStatus.paid, amountPaise: o.amountPaise, currency: o.currency, planId: o.planId, testId: o.testId, months: o.months, invoiceNumber: invoice?.number ?? null };
  }

  entitlements(userId: string) {
    return this.prisma.entitlement.findMany({
      where: { userId, revokedAt: null, endsAt: { gt: new Date() } },
      select: { id: true, planId: true, startsAt: true, endsAt: true, source: true },
      orderBy: { endsAt: 'desc' },
    });
  }

  async redeemCoupon(userId: string, rawCode: string) {
    const code = rawCode.trim().toUpperCase();
    const coupon = await this.prisma.coupon.findUnique({ where: { code } });
    const now = new Date();
    if (!coupon || !coupon.active || (coupon.expiresAt && coupon.expiresAt < now)) {
      throw badRequest('INVALID_COUPON', 'This coupon is not valid');
    }

    await this.prisma.$transaction(async (tx) => {
      // one redemption per student and code, even when two taps arrive together
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`coupon:${userId}:${code}`}))`;
      const already = await tx.auditLog.count({ where: { actor: userId, action: 'coupon.redeem', target: code } });
      if (already) throw conflict('COUPON_USED', 'You have already used this coupon');
      // Atomic cap check: the row only updates while uses remain.
      const claimed = await tx.$executeRaw`
        UPDATE "Coupon" SET "usedCount" = "usedCount" + 1
        WHERE "code" = ${code} AND ("maxUses" IS NULL OR "usedCount" < "maxUses")`;
      if (claimed === 0) throw conflict('COUPON_EXHAUSTED', 'This coupon has no uses left');
      await tx.entitlement.create({
        data: { userId, planId: coupon.planId, endsAt: new Date(now.getTime() + coupon.days * 86_400_000), source: 'coupon' },
      });
      await tx.auditLog.create({ data: { actor: userId, action: 'coupon.redeem', target: code } });
    });
    return this.entitlements(userId);
  }
}
