import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { StorageService } from './storage.service';

/**
 * Serves the public pictures (banners, question and current-affairs images) when no CDN is configured.
 * Only keys under `public/` are ever readable here; everything private (PDFs, doubt files) stays behind signed links.
 */
@ApiExcludeController()
@SkipThrottle()
@Controller('media')
export class MediaController {
  constructor(private readonly storage: StorageService) {}

  @Get('public/:folder/:file')
  async get(@Param('folder') folder: string, @Param('file') file: string, @Res() res: Response) {
    if (!/^[a-z-]+$/.test(folder) || !/^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/.test(file)) throw new NotFoundException();
    const obj = await this.storage.readPublic(`public/${folder}/${file}`);
    if (!obj) throw new NotFoundException();
    res.setHeader('Content-Type', obj.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); // keys are random and never reused
    res.setHeader('X-Content-Type-Options', 'nosniff');
    obj.body.pipe(res);
  }
}
