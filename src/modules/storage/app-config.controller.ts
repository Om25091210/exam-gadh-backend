import { Controller, Get } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SettingsService } from '../settings/settings.service';

/**
 * What the Android app asks on start: is a newer build out, and must this one update? Public (it runs before sign-in) and tiny.
 * The numbers are the Play Store `versionCode`s, edited by an admin in Settings after each release.
 */
@ApiExcludeController()
@Controller('app')
export class AppConfigController {
  constructor(private readonly settings: SettingsService) {}

  @Get('version')
  async version() {
    const [latest, min, name, storeUrl] = await Promise.all([this.settings.get('app.latestVersionCode'), this.settings.get('app.minVersionCode'), this.settings.get('app.latestVersionName'), this.settings.get('app.storeUrl')]);
    return { latestVersionCode: latest, minVersionCode: Math.min(min, latest), latestVersionName: name, storeUrl };
  }
}
