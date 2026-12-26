import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { zod } from '../../common/zod';
import { AdminRequest } from '../admin-auth/admin-auth.types';
import { AdminController, RequirePermission } from '../admin-auth/admin.decorators';
import { adminTicketsQuery, createTicket, SupportService, ticketReply } from './support.service';

@ApiTags('support')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('support/tickets')
export class SupportController {
  constructor(private readonly svc: SupportService) {}

  @Post()
  create(@CurrentUser() u: AuthUser, @Body(zod(createTicket)) b: z.infer<typeof createTicket>) {
    return this.svc.create(u.id, b);
  }

  @Get()
  mine(@CurrentUser() u: AuthUser) {
    return this.svc.mine(u.id);
  }

  @Get(':id')
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.getMine(u.id, id);
  }
}

@AdminController('support')
export class AdminSupportController {
  constructor(private readonly svc: SupportService) {}

  @Get()
  @RequirePermission('doubts:read')
  list(@Query(zod(adminTicketsQuery)) q: z.infer<typeof adminTicketsQuery>) {
    return this.svc.adminList(q);
  }

  @Get('counts')
  @RequirePermission('doubts:read')
  counts() {
    return this.svc.counts();
  }

  @Post(':id/reply')
  @RequirePermission('doubts:answer')
  reply(@Req() r: AdminRequest, @Param('id', ParseUUIDPipe) id: string, @Body(zod(ticketReply)) b: z.infer<typeof ticketReply>) {
    return this.svc.adminReply(r.admin.id, id, b);
  }
}
