import { Global, Module } from '@nestjs/common';
import { AdminNotificationsController } from './admin-notifications.controller';
import { NotificationJobs } from './notification-jobs';
import { NotificationsController } from './notifications.controller';
import { PushService } from './push.service';
import { NotificationsService } from './notifications.service';

@Global()
@Module({ controllers: [NotificationsController, AdminNotificationsController], providers: [NotificationsService, NotificationJobs, PushService], exports: [NotificationsService, NotificationJobs, PushService] })
export class NotificationsModule {}
