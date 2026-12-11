import { Injectable, Logger } from '@nestjs/common';
import { GoogleAuth } from 'google-auth-library';
import { PrismaService } from '../../prisma/prisma.service';

export interface PushMessage {
  title: string;
  body: string;
  /** Opaque routing data for the app (kind, ids). Values are stringified for FCM. */
  data?: Record<string, unknown>;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const CONCURRENCY = 20;

/**
 * Delivers notifications to phones through Firebase Cloud Messaging (HTTP v1).
 * Configure with FCM_SERVICE_ACCOUNT_JSON (the service-account key file's JSON, or its base64). Without it every call is a
 * quiet no-op, so the in-app inbox keeps working in development and tests.
 */
@Injectable()
export class PushService {
  private readonly log = new Logger(PushService.name);
  private auth?: GoogleAuth;
  private projectId?: string;
  private readonly configured: boolean;

  constructor(private readonly prisma: PrismaService) {
    const raw = process.env.FCM_SERVICE_ACCOUNT_JSON?.trim();
    this.configured = false;
    if (!raw || process.env.NODE_ENV === 'test') return;
    try {
      const creds = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')) as { project_id: string };
      this.projectId = creds.project_id;
      this.auth = new GoogleAuth({ credentials: creds, scopes: [SCOPE] });
      this.configured = true;
    } catch {
      this.log.error('FCM_SERVICE_ACCOUNT_JSON is not valid JSON: push notifications are off');
    }
  }

  get enabled() {
    return this.configured;
  }

  /** Push to every phone of the given users. `byUser` lets the caller word the message per user (language). Never throws. */
  async sendToUsers(messages: Array<{ userId: string; message: PushMessage }>): Promise<number> {
    if (!this.configured || messages.length === 0) return 0;
    try {
      const rows = await this.prisma.deviceToken.findMany({ where: { userId: { in: [...new Set(messages.map((m) => m.userId))] } }, select: { userId: true, token: true } });
      const byUser = new Map<string, string[]>();
      for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r.token]);
      const jobs: Array<{ token: string; message: PushMessage }> = [];
      for (const m of messages) for (const token of byUser.get(m.userId) ?? []) jobs.push({ token, message: m.message });
      let sent = 0;
      for (let i = 0; i < jobs.length; i += CONCURRENCY) {
        const res = await Promise.all(jobs.slice(i, i + CONCURRENCY).map((j) => this.sendOne(j.token, j.message)));
        sent += res.filter(Boolean).length;
      }
      return sent;
    } catch (e) {
      this.log.error(`push failed: ${(e as Error).message}`);
      return 0;
    }
  }

  private async sendOne(token: string, m: PushMessage): Promise<boolean> {
    const access = await this.auth!.getAccessToken();
    const data = Object.fromEntries(Object.entries(m.data ?? {}).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, notification: { title: m.title, body: m.body }, data, android: { priority: 'HIGH', notification: { channel_id: 'general', sound: 'default' } } } }),
    });
    if (r.ok) return true;
    const text = await r.text();
    // a token the user uninstalled/reset: forget it
    if (r.status === 404 || text.includes('UNREGISTERED') || text.includes('INVALID_ARGUMENT')) await this.prisma.deviceToken.deleteMany({ where: { token } });
    else this.log.warn(`FCM ${r.status}: ${text.slice(0, 200)}`);
    return false;
  }
}
