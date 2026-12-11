import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { zod } from '../../common/zod';
import { calendarQuery, syllabusQuery, createBody, dayQuery, moveBody, StudyPlannerService, updateBody } from './study-planner.service';
import { istDateString } from '../../common/ist';
import { Clock } from '../../common/clock';

@ApiTags('study-planner')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('syllabus')
export class SyllabusController {
  constructor(private readonly svc: StudyPlannerService) {}

  /** The official syllabus of an exam stage, paper by paper. */
  @Get()
  async syllabus(@CurrentUser() u: AuthUser, @Query(zod(syllabusQuery)) q: z.infer<typeof syllabusQuery>) {
    return this.svc.officialSyllabus(q.examId, q.stage, await this.svc.userLang(u.id));
  }
}

@ApiTags('study-planner')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('planner')
export class StudyPlannerController {
  constructor(private readonly svc: StudyPlannerService, private readonly clock: Clock) {}

  @Get('options')
  options(@CurrentUser() u: AuthUser) {
    return this.svc.options(u.id);
  }

  @Get()
  mine(@CurrentUser() u: AuthUser) {
    return this.svc.mine(u.id);
  }

  @Post()
  create(@CurrentUser() u: AuthUser, @Body(zod(createBody)) b: z.infer<typeof createBody>) {
    return this.svc.create(u.id, b);
  }

  @Patch()
  update(@CurrentUser() u: AuthUser, @Body(zod(updateBody)) b: z.infer<typeof updateBody>) {
    return this.svc.update(u.id, b);
  }

  @Delete()
  @HttpCode(200)
  remove(@CurrentUser() u: AuthUser) {
    return this.svc.remove(u.id);
  }

  @Post('reschedule')
  @HttpCode(200)
  reschedule(@CurrentUser() u: AuthUser) {
    return this.svc.reschedule(u.id);
  }

  @Get('subjects')
  subjects(@CurrentUser() u: AuthUser) {
    return this.svc.subjects(u.id);
  }

  @Get('calendar')
  calendar(@CurrentUser() u: AuthUser, @Query(zod(calendarQuery)) q: z.infer<typeof calendarQuery>) {
    return this.svc.calendar(u.id, q.month);
  }

  @Get('day')
  day(@CurrentUser() u: AuthUser, @Query(zod(dayQuery)) q: z.infer<typeof dayQuery>) {
    return this.svc.day(u.id, q.date ?? istDateString(this.clock.now()));
  }

  @Post('tasks/:id/done')
  @HttpCode(200)
  done(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.setStatus(u.id, id, 'done');
  }

  @Post('tasks/:id/skip')
  @HttpCode(200)
  skip(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.setStatus(u.id, id, 'skipped');
  }

  @Post('tasks/:id/undo')
  @HttpCode(200)
  undo(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.setStatus(u.id, id, 'pending');
  }

  @Put('tasks/:id/move')
  move(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body(zod(moveBody)) b: z.infer<typeof moveBody>) {
    return this.svc.move(u.id, id, b);
  }
}
