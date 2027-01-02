import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CreateOrderDto, CreateTestOrderDto, RedeemCouponDto, VerifyPaymentDto } from './billing.dto';
import { BillingService } from './billing.service';

@ApiTags('billing')
@Controller()
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get('plans')
  plans() {
    return this.billing.plans();
  }

  @Get('entitlements')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  entitlements(@CurrentUser() user: AuthUser) {
    return this.billing.entitlements(user.id);
  }

  @Post('billing/orders')
  @HttpCode(201)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  order(@CurrentUser() user: AuthUser, @Body() dto: CreateOrderDto) {
    return this.billing.createOrder(user.id, dto.planId, dto.months);
  }

  /** Pay-per-test: opens a checkout for one test at its own price. */
  @Post('billing/test-orders')
  @HttpCode(201)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  testOrder(@CurrentUser() user: AuthUser, @Body() dto: CreateTestOrderDto) {
    return this.billing.createTestOrder(user.id, dto.testId);
  }

  @Post('billing/verify')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  verify(@CurrentUser() user: AuthUser, @Body() dto: VerifyPaymentDto) {
    return this.billing.verify(user.id, dto.razorpay_order_id, dto.razorpay_payment_id, dto.razorpay_signature);
  }

  /** The result page asks this: the order's real state, checked against Razorpay when our record still says unpaid. */
  @Get('billing/orders/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  orderStatus(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.orderStatus(user.id, id);
  }

  /** "I paid but see nothing": asks Razorpay about this student's recent unpaid orders and credits any that were paid. */
  @Post('billing/sync')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async sync(@CurrentUser() user: AuthUser) {
    const credited = await this.billing.syncPending(user.id);
    return { credited, entitlements: await this.billing.entitlements(user.id) };
  }

  @Post('coupons/redeem')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  redeem(@CurrentUser() user: AuthUser, @Body() dto: RedeemCouponDto) {
    return this.billing.redeemCoupon(user.id, dto.code);
  }

  /** Razorpay -> us. Authenticated by the HMAC of the raw body, not by a user token. */
  @Post('billing/webhook')
  @HttpCode(200)
  @SkipThrottle()
  @ApiExcludeEndpoint()
  webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return this.billing.handleWebhook(req.rawBody, signature);
  }
}
