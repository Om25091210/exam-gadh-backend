import { Inject, Injectable, Logger } from '@nestjs/common';
import { TranslateClient, TranslateTextCommand } from '@aws-sdk/client-translate';
import { ApiError } from '../../common/api-error';
import { ENV, Env } from '../../config/env';

const MARK = /(\[\/?(?:b|i|k|h|sub|sup)\])/;
export const MAX_TRANSLATE_CHARS = 20_000;

/**
 * English -> Hindi (and back) for the admin forms, through Amazon Translate: no extra account, billed per character
 * (about US$15 per million; a whole page of notes costs a fraction of a rupee) and the first 2 million characters a month are free for the first year.
 * The inline markers [b] [i] [k] [h] [sub] [sup] never reach the translator: text is cut at the markers, translated piece by piece and put back,
 * so formatting survives exactly.
 */
@Injectable()
export class TranslateService {
  private readonly log = new Logger(TranslateService.name);
  private readonly client: TranslateClient;

  constructor(@Inject(ENV) env: Env) {
    this.client = new TranslateClient({ region: env.awsRegion });
  }

  private async one(text: string, from: 'en' | 'hi', to: 'en' | 'hi'): Promise<string> {
    const lead = text.match(/^\s*/)![0];
    const tail = text.match(/\s*$/)![0];
    const core = text.trim();
    const r = await this.client.send(new TranslateTextCommand({ Text: core, SourceLanguageCode: from, TargetLanguageCode: to }));
    return lead + (r.TranslatedText ?? core) + tail;
  }

  async translate(texts: string[], from: 'en' | 'hi', to: 'en' | 'hi'): Promise<string[]> {
    const total = texts.reduce((n, t) => n + t.length, 0);
    if (total > MAX_TRANSLATE_CHARS) throw new ApiError(413, 'TOO_MUCH_TEXT', `Translate at most ${MAX_TRANSLATE_CHARS} characters at a time`);
    const cache = new Map<string, string>();
    try {
      const out: string[] = [];
      for (const text of texts) {
        const parts = text.split(MARK);
        const done: string[] = [];
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          if (i % 2 === 1 || !/\p{L}/u.test(p)) { done.push(p); continue; } // a marker, or only numbers / punctuation: nothing to translate
          if (!cache.has(p)) cache.set(p, await this.one(p, from, to));
          done.push(cache.get(p)!);
        }
        out.push(done.join(''));
      }
      return out;
    } catch (e) {
      this.log.error(`translate failed: ${(e as Error).message}`);
      throw new ApiError(502, 'TRANSLATE_FAILED', 'Automatic translation is not available right now. Please type the text.');
    }
  }
}
