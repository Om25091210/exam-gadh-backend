import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { MailService } from './mail.service';
import { AdminSupportController, SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({ imports: [NotificationsModule], controllers: [SupportController, AdminSupportController], providers: [SupportService, MailService] })
export class SupportModule {}
