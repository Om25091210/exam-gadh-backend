import { Controller, Delete, Get, HttpCode, Param, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { zod } from '../../common/zod';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { NotesService } from './notes.service';

const libraryQuery = z.object({ lang: z.enum(['en', 'hi']).optional(), exam: z.string().max(40).optional(), stage: z.enum(['prelims', 'mains']).optional(), area: z.string().max(20).optional(), code: z.string().max(60).optional() });
const searchQuery = z.object({ q: z.string().trim().min(2).max(60), lang: z.enum(['en', 'hi']).optional() });
const caQuery = z.object({ lang: z.enum(['en', 'hi']).optional() });

@ApiTags('notes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class NotesController {
  constructor(private readonly svc: NotesService) {}

  /** Subjects -> topics with progress (the notes home). */
  @Get('library/notes')
  library(@CurrentUser() u: AuthUser, @Query(zod(libraryQuery)) q: z.infer<typeof libraryQuery>) {
    return this.svc.library(u.id, q);
  }

  /** Interview notes (their own tab). */
  @Get('library/interview')
  interview(@CurrentUser() u: AuthUser, @Query(zod(caQuery)) q: z.infer<typeof caQuery>) {
    return this.svc.interviewNotes(u.id, q);
  }

  /** Find any subject, chapter or word in the notes. */
  @Get('library/notes/search')
  search(@CurrentUser() u: AuthUser, @Query(zod(searchQuery)) q: z.infer<typeof searchQuery>) {
    return this.svc.search(u.id, q);
  }

  /** The current-affairs section: Chhattisgarh and India, each with topic-wise notes and one note per month. */
  @Get('library/ca')
  compilations(@CurrentUser() u: AuthUser, @Query(zod(caQuery)) q: z.infer<typeof caQuery>) {
    return this.svc.compilations(u.id, q);
  }

  /** One topic: clickable index (every subtopic title), the text of the sections the student may read, signed picture links, next topic. */
  @Get('notes/:id')
  note(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.get(u.id, id);
  }

  @Put('notes/:id/read')
  @HttpCode(200)
  read(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.setRead(u.id, id, true);
  }

  @Delete('notes/:id/read')
  @HttpCode(200)
  unread(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.setRead(u.id, id, false);
  }
}
