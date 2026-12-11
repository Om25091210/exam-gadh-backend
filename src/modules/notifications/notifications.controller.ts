import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { zod } from '../../common/zod';
import { listQuery, NotificationsService } from './notifications.service';

const deviceBody = z.object({ token: z.string().min(20).max(4096), platform: z.enum(['android', 'ios']).default('android') });

@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly svc: NotificationsService) {}

  @Get()
  list(@CurrentUser() u: AuthUser, @Query(zod(listQuery)) q: z.infer<typeof listQuery>) {
    return this.svc.list(u.id, q);
  }

  @Get('unread-count')
  unread(@CurrentUser() u: AuthUser) {
    return this.svc.unreadCount(u.id);
  }

  /** The phone's FCM token, sent after sign-in (and whenever it changes) so the server can push to it. */
  @Post('devices')
  @HttpCode(204)
  async registerDevice(@CurrentUser() u: AuthUser, @Body(zod(deviceBody)) b: z.infer<typeof deviceBody>) {
    await this.svc.registerDevice(u.id, b.token, b.platform);
  }

  @Delete('devices')
  @HttpCode(204)
  async unregisterDevice(@CurrentUser() u: AuthUser, @Body(zod(z.object({ token: z.string().min(20).max(4096) }))) b: { token: string }) {
    await this.svc.unregisterDevice(u.id, b.token);
  }

  @Post('read-all')
  @HttpCode(200)
  readAll(@CurrentUser() u: AuthUser) {
    return this.svc.markAllRead(u.id);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.svc.markRead(u.id, id);
  }
}
