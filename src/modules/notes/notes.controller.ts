import { Controller, Delete, Get, HttpCode, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AuthUser, JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { NotesService } from './notes.service';

@ApiTags('notes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class NotesController {
  constructor(private readonly svc: NotesService) {}

  /** Subjects -> topics with progress (the notes home). */
  @Get('library/notes')
  library(@CurrentUser() u: AuthUser) {
    return this.svc.library(u.id);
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
