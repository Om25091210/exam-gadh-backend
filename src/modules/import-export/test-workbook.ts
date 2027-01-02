import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { mapRow, RowIssue } from './question-sheet';
import { PreparedQuestion } from '../questions/question-input';

/**
 * A "test workbook": one sheet per test (plus an optional "Index" sheet naming them), every sheet with the same 20 bilingual columns:
 *   1-10  Topic, Subtopic, Difficulty, Question, Option 1-4, Correct Option, Explanation   (English)
 *   11-20 the same ten in Hindi
 * The "Correct Option" cell holds the text of the right option (a letter or 1-4 is accepted too).
 */
export const MAX_SHEETS = 200;
export const MAX_QUESTIONS = 20_000;

const txt = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((r) => r.text).join('').trim();
    if ('result' in v) return String(v.result ?? '').trim();
    if ('text' in v) return String((v as { text: string }).text).trim();
    if (v instanceof Date) return v.toISOString();
  }
  return String(v).trim();
};
const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

export interface SheetRow {
  row: number;
  topicEn: string;
  topicHi: string;
  subEn: string;
  subHi: string;
  difficulty: string;
  en: { stem: string; options: string[]; answer: string; explanation: string };
  hi: { stem: string; options: string[]; answer: string; explanation: string };
}
export interface WorkbookTest {
  sheet: string;
  code: string;
  nameHi: string | null;
  rows: SheetRow[];
}
export interface ParsedWorkbook {
  tests: WorkbookTest[];
  problems: RowIssue[];
}

export async function parseTestWorkbook(buf: Buffer): Promise<ParsedWorkbook> {
  if (buf.subarray(0, 2).toString('latin1') !== 'PK') throw new Error('not a valid .xlsx file');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  if (wb.worksheets.length > MAX_SHEETS + 1) throw new Error(`at most ${MAX_SHEETS} test sheets per workbook`);
  const index = new Map<string, { name: string }>();
  const problems: RowIssue[] = [];
  const tests: WorkbookTest[] = [];
  let total = 0;
  for (const ws of wb.worksheets) {
    if (ws.name.trim().toLowerCase() === 'index') {
      ws.eachRow((row, n) => { if (n > 1) { const code = txt(row.getCell(1).value); if (code) index.set(norm(code), { name: txt(row.getCell(2).value) }); } });
      continue;
    }
    const head = norm(txt(ws.getRow(1).getCell(4).value));
    if (!head.startsWith('question')) {
      problems.push({ row: 1, field: ws.name, message: `sheet "${ws.name}" does not have the 20-column layout (column 4 must be "Question (English)"); it was skipped` });
      continue;
    }
    const rows: SheetRow[] = [];
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const c = (i: number) => txt(row.getCell(i).value);
      const qEn = c(4);
      const qHi = c(14);
      if (!qEn && !qHi) return;
      rows.push({
        row: n,
        topicEn: c(1), subEn: c(2), difficulty: c(3),
        en: { stem: qEn, options: [c(5), c(6), c(7), c(8)], answer: c(9), explanation: c(10) },
        topicHi: c(11), subHi: c(12),
        hi: { stem: qHi, options: [c(15), c(16), c(17), c(18)], answer: c(19), explanation: c(20) },
      });
    });
    total += rows.length;
    if (total > MAX_QUESTIONS) throw new Error(`at most ${MAX_QUESTIONS} questions per workbook`);
    if (rows.length) tests.push({ sheet: ws.name, code: ws.name.trim(), nameHi: index.get(norm(ws.name))?.name || null, rows });
    else problems.push({ row: 1, field: ws.name, message: `sheet "${ws.name}" has no questions; it was skipped` });
  }
  // the Index sheet may come after the test sheets
  for (const t of tests) t.nameHi ??= index.get(norm(t.code))?.name || null;
  return { tests, problems };
}

/** The right option as 0-3: by the option's text first, then by a letter or number. */
function answerIndex(side: { options: string[]; answer: string }): number | undefined {
  const a = norm(side.answer);
  if (!a) return undefined;
  const byText = side.options.map((o, i) => (norm(o) === a ? i : -1)).filter((i) => i >= 0);
  if (byText.length === 1) return byText[0];
  if (byText.length > 1) return undefined; // two options with the same text: cannot tell which one is meant
  if (/^[a-d]$/.test(a)) return a.charCodeAt(0) - 97;
  if (/^[1-4]$/.test(a)) return Number(a) - 1;
  const m = /^(?:option|विकल्प)\s*([1-4])$/.exec(a);
  return m ? Number(m[1]) - 1 : undefined;
}

export interface TaxonomyResolver {
  topic(en: string, hi: string): string;
  subtopic(topicCode: string, en: string, hi: string): string | null;
}

export interface MappedQuestion {
  test: string;
  row: number;
  prepared: PreparedQuestion;
}

/** Validates every row of every sheet with the same rules as the normal question import. */
export function mapWorkbook(tests: WorkbookTest[], tax: TaxonomyResolver, examId: string | null): { questions: Map<string, MappedQuestion[]>; issues: RowIssue[] } {
  const issues: RowIssue[] = [];
  const questions = new Map<string, MappedQuestion[]>();
  for (const t of tests) {
    const list: MappedQuestion[] = [];
    const seen = new Set<string>();
    for (const r of t.rows) {
      const where = `${t.sheet} row ${r.row}`;
      const fail = (field: string, message: string) => issues.push({ row: r.row, field: t.sheet, message: `${where}: ${field} ${message}` });
      const ia = answerIndex(r.en);
      const ib = answerIndex(r.hi);
      if (ia === undefined && ib === undefined) { fail('answer', `"${r.en.answer}" is not one of the options`); continue; }
      if (ia !== undefined && ib !== undefined && ia !== ib) { fail('answer', `English points to option ${ia + 1} but Hindi to option ${ib + 1}`); continue; }
      const topic = tax.topic(r.topicEn, r.topicHi);
      const sub = r.subEn ? tax.subtopic(topic, r.subEn, r.subHi) : null;
      const raw: Record<string, string> = { type: 'single', topic, subtopic: sub ?? '', difficulty: r.difficulty, answer: 'ABCD'[(ia ?? ib)!], source: 'original' };
      for (const [l, s] of [['en', r.en], ['hi', r.hi]] as const) {
        Object.assign(raw, { [`${l}_stem`]: s.stem, [`${l}_option_a`]: s.options[0], [`${l}_option_b`]: s.options[1], [`${l}_option_c`]: s.options[2], [`${l}_option_d`]: s.options[3], [`${l}_explanation`]: s.explanation });
      }
      const m = mapRow(raw, r.row);
      if (!m.prepared) { for (const i of m.issues) fail(i.field ?? 'row', i.message); continue; }
      if (examId) m.prepared.data.examId = examId;
      if (seen.has(m.prepared.data.contentHash)) { fail('question', 'is repeated inside this test'); continue; }
      seen.add(m.prepared.data.contentHash);
      list.push({ test: t.sheet, row: r.row, prepared: m.prepared });
    }
    questions.set(t.sheet, list);
  }
  return { questions, issues };
}

/** "ExamGadh_CGPSC_Prelims_Bilingual_Columnwise.xlsx" (maybe with an upload prefix) -> "ExamGadh CGPSC Prelims Bilingual Columnwise" */
export function titleFromFileName(name: string): string {
  const base = name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{8}-/i, '');
  return base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Imported tests';
}

export const shortHash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 6);
export { norm as normName };
