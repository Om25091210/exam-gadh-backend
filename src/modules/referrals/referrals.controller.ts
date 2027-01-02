import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { zod } from '../../common/zod';
import { redeemReferral, ReferralsService } from './referrals.service';

@ApiTags('referrals')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly svc: ReferralsService) {}

  @Get('me')
  me(@CurrentUser() u: AuthUser) {
    return this.svc.me(u.id);
  }

  @Post('redeem')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  redeem(@CurrentUser() u: AuthUser, @Body(zod(redeemReferral)) b: z.infer<typeof redeemReferral>) {
    return this.svc.redeem(u.id, b.code);
  }
}
