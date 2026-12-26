import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { Injectable, Logger } from '@nestjs/common';

/**
 * Sends the few e-mails the platform needs (new support tickets to the team). Uses Amazon SES with the server's IAM role.
 * Sending never blocks or fails the request that caused it: a failure is logged and the ticket is still saved (it also shows in the admin panel).
 */
@Injectable()
export class MailService {
  private readonly log = new Logger(MailService.name);
  private client?: SESv2Client;
  readonly from = process.env.MAIL_FROM ?? 'examgadh0@gmail.com';
  readonly supportTo = (process.env.SUPPORT_EMAIL_TO ?? 'examgadh0@gmail.com').split(',').map((x) => x.trim()).filter(Boolean);

  async send(to: string[], subject: string, text: string, replyTo?: string): Promise<boolean> {
    if (process.env.NODE_ENV === 'test' || process.env.MAIL_DISABLED === '1' || to.length === 0) return false;
    try {
      this.client ??= new SESv2Client({ region: process.env.AWS_REGION ?? 'ap-south-1' });
      await this.client.send(new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: to },
        ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
        Content: { Simple: { Subject: { Data: subject.slice(0, 200), Charset: 'UTF-8' }, Body: { Text: { Data: text, Charset: 'UTF-8' } } } },
      }));
      return true;
    } catch (e) {
      this.log.warn(`mail to ${to.join(',')} failed: ${(e as Error).message}`);
      return false;
    }
  }
}
