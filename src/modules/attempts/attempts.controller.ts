import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { TestKind } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { AccessService } from '../../access/access.service';
import { TestsCatalogService } from '../tests/tests-catalog.service';
import { SaveStateDto, StartAttemptDto, SubmitDto } from './attempts.dto';
import { AttemptsService } from './attempts.service';
import { ResultsService } from './results.service';

class CatalogQuery {
  @IsOptional() @IsString() @MaxLength(40) examId?: string;
  @IsOptional() @IsEnum(TestKind) kind?: TestKind;
  @IsOptional() @IsString() @MaxLength(40) area?: string;
  /** comma separated kinds, e.g. pyq,sectional */
  @IsOptional() @IsString() @MaxLength(120) kinds?: string;
  @IsOptional() @IsIn(['sort', 'new']) order?: 'sort' | 'new';
  @IsOptional() @IsString() @MaxLength(40) subjectCode?: string;
  @IsOptional() @IsString() @MaxLength(40) topicCode?: string;
  @IsOptional() @IsString() @MaxLength(60) q?: string;
  @IsOptional() @IsIn(['free', 'paid']) access?: 'free' | 'paid';
  @IsOptional() @IsString() @MaxLength(40) seriesId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1900) @Max(2100) pyqYear?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) pageSize?: number;
}

class LeaderboardQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/** The browser tab / app instance id; two tabs of one attempt have different ids. */
const clientIdOf = (h?: string) => (h && h.length <= 64 ? h : 'default');

@ApiTags('tests')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class AttemptsController {
  constructor(
    private readonly catalog: TestsCatalogService,
    private readonly attempts: AttemptsService,
    private readonly results: ResultsService,
    private readonly access: AccessService,
  ) {}

  @Get('tests')
  async list(@CurrentUser() u: AuthUser, @Query() q: CatalogQuery) {
    const kinds = q.kinds ? (q.kinds.split(',').map((k) => k.trim()).filter((k) => (Object.values(TestKind) as string[]).includes(k)) as TestKind[]) : undefined;
    return this.catalog.list(u.id, { ...q, examId: await this.access.examFor(u.id, q.examId), kinds, page: q.page ?? 1, pageSize: q.pageSize ?? 20 });
  }

  /** The Test tab's map: counts for full-length, subject-wise, live and exam-special tests. */
  @Get('tests/hub')
  async hub(@CurrentUser() u: AuthUser, @Query('examId') examId?: string) {
    return this.catalog.hub(u.id, await this.access.examFor(u.id, examId));
  }

  /** The live-test section (upcoming, open now, just ended) with countdown values. */
  @Get('tests/live')
  async live(@CurrentUser() u: AuthUser, @Query('examId') examId?: string) {
    return this.catalog.liveBoard(u.id, await this.access.examFor(u.id, examId));
  }

  /** Topic list (with the number of test sets) of one subject-wise area. */
  @Get('tests/areas/:area/topics')
  async areaTopics(@CurrentUser() u: AuthUser, @Param('area') area: string, @Query('examId') examId?: string) {
    return this.catalog.areaTopics(u.id, area.slice(0, 20), await this.access.examFor(u.id, examId));
  }

  /** Subjects of one subject-wise area with paper / set counts. */
  @Get('tests/areas/:area/subjects')
  async areaSubjects(@CurrentUser() u: AuthUser, @Param('area') area: string, @Query('examId') examId?: string) {
    return this.catalog.areaSubjects(u.id, area.slice(0, 20), await this.access.examFor(u.id, examId));
  }

  /** Find a subject or chapter by name (English or Hindi). */
  @Get('tests/search')
  async search(@CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('examId') examId?: string) {
    const term = (q ?? '').trim().slice(0, 60);
    return term.length < 2 ? { subjects: [], topics: [] } : this.catalog.search(term, await this.access.examFor(u.id, examId));
  }

  @Get('tests/:id')
  detail(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalog.detail(u.id, id);
  }

  @Get('tests/:id/leaderboard')
  leaderboard(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: LeaderboardQuery) {
    return this.results.leaderboard(u.id, id, q.limit ?? 50);
  }

  @Post('tests/:id/attempts')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  start(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StartAttemptDto, @Headers('x-client-id') client?: string) {
    return this.attempts.startOrResume(u.id, id, dto, clientIdOf(client));
  }

  @Get('attempts/:id')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  open(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Headers('x-client-id') client?: string) {
    return this.attempts.open(u.id, id, clientIdOf(client));
  }

  @Put('attempts/:id/state')
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  save(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveStateDto, @Headers('x-client-id') client?: string) {
    return this.attempts.saveState(u.id, id, dto, clientIdOf(client));
  }

  @Post('attempts/:id/sections/advance')
  @HttpCode(200)
  advance(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Headers('x-client-id') client?: string) {
    return this.attempts.advanceSection(u.id, id, clientIdOf(client));
  }

  @Post('attempts/:id/submit')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async submit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmitDto) {
    await this.attempts.submit(u.id, id, dto.submitKey, dto.answers);
    return this.results.result(u.id, id);
  }

  @Get('attempts/:id/result')
  result(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.results.result(u.id, id);
  }

  @Get('attempts/:id/review')
  review(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.results.review(u.id, id);
  }
}
