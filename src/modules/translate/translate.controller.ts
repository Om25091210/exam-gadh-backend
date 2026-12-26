import { Body, HttpCode, Module, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { zod } from '../../common/zod';
import { AdminController, RequirePermission } from '../admin-auth/admin.decorators';
import { TranslateService } from './translate.service';

const body = z.object({
  texts: z.array(z.string().max(8000)).min(1).max(60),
  from: z.enum(['en', 'hi']).default('en'),
  to: z.enum(['en', 'hi']).default('hi'),
});

@AdminController('translate')
export class AdminTranslateController {
  constructor(private readonly svc: TranslateService) {}

  /** Machine-translates form text (markers kept). The editor always reviews the result before saving. */
  @Post()
  @HttpCode(200)
  @RequirePermission('content:write')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async translate(@Body(zod(body)) b: z.infer<typeof body>) {
    return { texts: await this.svc.translate(b.texts, b.from, b.to) };
  }
}

@Module({ controllers: [AdminTranslateController], providers: [TranslateService] })
export class TranslateModule {}
