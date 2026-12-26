import { Global, Module } from '@nestjs/common';
import { Clock, SystemClock } from '../../common/clock';
import { AppConfigController } from '../storage/app-config.controller';
import { SettingsService } from './settings.service';

@Global()
@Module({
  controllers: [AppConfigController],
  providers: [SettingsService, { provide: Clock, useClass: SystemClock }],
  exports: [SettingsService, Clock],
})
export class SettingsModule {}
