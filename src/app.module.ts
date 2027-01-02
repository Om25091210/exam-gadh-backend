import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AccessModule } from './access/access.module';
import { AuthModule } from './auth/auth.module';
import { BillingModule } from './billing/billing.module';
import { ENV, Env, loadEnv } from './config/env';
import { ContentController } from './content/content.controller';
import { HealthController } from './health/health.controller';
import { AttemptsModule } from './modules/attempts/attempts.module';
import { SettingsModule } from './modules/settings/settings.module';
import { AdminAuthModule } from './modules/admin-auth/admin-auth.module';
import { AuditModule } from './modules/audit/audit.service';
import { TaxonomyModule } from './modules/taxonomy/taxonomy.module';
import { QuestionsModule } from './modules/questions/questions.module';
import { ImportExportModule } from './modules/import-export/import-export.module';
import { TestsAdminModule } from './modules/tests-admin/tests-admin.module';
import { AdminOpsModule } from './modules/admin-ops/admin-ops.module';
import { CommerceAdminModule } from './modules/commerce-admin/commerce-admin.module';
import { ContentAdminModule } from './modules/content-admin/content-admin.module';
import { StorageModule } from './modules/storage/storage.service';
import { NotesModule } from './modules/notes/notes.module';
import { StudentContentModule } from './modules/student-content/student-content.module';
import { StudentMeModule } from './modules/student-me/student-me.module';
import { MentorModule } from './modules/mentor/mentor.module';
import { StudyPlannerModule } from './modules/study-planner/study-planner.module';
import { DoubtsModule } from './modules/doubts/doubts.module';
import { SupportModule } from './modules/support/support.module';
import { ReferralsModule } from './modules/referrals/referrals.module';
import { BattleModule } from './modules/battle/battle.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AdminUploadsController } from './modules/storage/uploads.controller';
import { PrismaModule } from './prisma/prisma.module';
import { UsersController } from './users/users.controller';
import { Global, Module as NestModule } from '@nestjs/common';

@Global()
@NestModule({
  providers: [{ provide: ENV, useFactory: () => loadEnv() }],
  exports: [ENV],
})
class ConfigModule {}

@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({
        pinoHttp: {
          level: env.logLevel,
          autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/health') },
          // Secrets never reach the logs.
          redact: {
            paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-razorpay-signature"]', 'req.body.idToken', 'req.body.refreshToken'],
            censor: '[redacted]',
          },
        },
      }),
    }),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 120 }],
      // Only the test suite turns this off (see test/setup-env.ts); a dedicated spec proves it works.
      skipIf: () => process.env.THROTTLE_DISABLED === '1',
    }),
    PrismaModule,
    AccessModule,
    AuthModule,
    BillingModule,
    SettingsModule,
    AuditModule,
    AdminAuthModule,
    TaxonomyModule,
    QuestionsModule,
    ImportExportModule,
    TestsAdminModule,
    AdminOpsModule,
    CommerceAdminModule,
    ContentAdminModule,
    StorageModule,
    StudentContentModule,
    NotesModule,
    StudentMeModule,
    MentorModule,
    StudyPlannerModule,
    DoubtsModule,
    SupportModule,
    ReferralsModule,
    BattleModule,
    NotificationsModule,
    AttemptsModule,
  ],
  controllers: [HealthController, ContentController, UsersController, AdminUploadsController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
