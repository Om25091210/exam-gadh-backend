/**
 * Rule-based study-plan engine (no AI). Pure functions: the same input always gives the same plan.
 *
 *   1. free time of a day   = wake-up + 30 min ... bed time - 30 min, minus the work block widened by 1 hour on both sides
 *   2. topics               = syllabus order, interleaved across subjects, weak and "focus" subjects first
 *   3. each topic           = study blocks (<= 60 min) + a practice block, then revision after 1, 3 and 7 days
 *   4. every week           = one mock-test day; the last days before the exam are revision and mocks only
 *   5. every block is given a clock time inside the free windows, nearest to the student's preferred time of day
 * Tasks a student already finished (or skipped) are passed in, kept as they are, and never planned again.
 */

export type Level = 'beginner' | 'intermediate' | 'advanced';
export type DayPart = 'early' | 'morning' | 'afternoon' | 'evening' | 'night';
export type TaskType = 'study' | 'practice' | 'revision' | 'mock';

export interface Routine {
  hoursPerDay: number;
  /** 0 = Sunday ... 6 = Saturday */
  studyDays: number[];
  /** minutes after midnight, IST */
  wakeMin: number;
  bedMin: number;
  /** working professionals: the job, with one free hour kept on each side */
  workStartMin?: number | null;
  workEndMin?: number | null;
  window: DayPart;
  level: Level;
}

export interface SyllabusItem {
  code: string;
  subjectCode: string;
  subjectEn: string;
  subjectHi: string;
  nameEn: string;
  nameHi: string;
  /** minutes a typical student needs to study the topic once */
  baseMinutes: number;
  accuracyPct: number | null;
  refKind: 'topic' | 'note' | 'syllabus';
  refId: string;
}

export interface GenInput {
  /** IST calendar day, YYYY-MM-DD */
  today: string;
  /** minutes since midnight now (IST): today's plan starts after this */
  nowMin: number;
  examDate?: string | null;
  routine: Routine;
  items: SyllabusItem[];
  /** subjectCode -> -1 (less time) | 0 | 1 (focus) */
  bias?: Record<string, number>;
  /** task key -> IST day it was finished */
  done?: Map<string, string>;
  skipped?: Set<string>;
}

export interface GenTask {
  date: string;
  startMin: number;
  minutes: number;
  type: TaskType;
  key: string;
  code?: string;
  subjectCode?: string;
  subjectEn?: string;
  subjectHi?: string;
  part?: number;
  parts?: number;
  titleEn: string;
  titleHi: string;
  refKind?: 'topic' | 'note' | 'syllabus';
  refId?: string;
}

export type PlanWarning =
  | { code: 'LESS_TIME_THAN_SYLLABUS'; itemsLeft: number; extraHoursPerDay: number }
  | { code: 'NO_FREE_TIME' }
  | { code: 'NO_SYLLABUS' }
  | { code: 'WORK_LEAVES_LITTLE_TIME'; freeMinutes: number }
  | { code: 'EXAM_TOO_CLOSE' };

export interface GenResult {
  tasks: GenTask[];
  endDate: string;
  warnings: PlanWarning[];
  stats: { items: number; studyDays: number; plannedMinutes: number; freeMinutesPerDay: number };
}

// ---------------------------------------------------------------- dates
const DAY = 86_400_000;
export const addDays = (ymd: string, n: number) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() + n * DAY).toISOString().slice(0, 10);
export const diffDays = (a: string, b: string) => Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / DAY);
export const dow = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();
const weekKey = (ymd: string) => addDays(ymd, -((dow(ymd) + 6) % 7)); // Monday of that week
const five = (m: number) => Math.round(m / 5) * 5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const MAX_HORIZON_DAYS = 240;
const GAP = 10; // minutes between two blocks
const LEVEL_FACTOR: Record<Level, number> = { beginner: 1.3, intermediate: 1, advanced: 0.75 };
const PART_RANGE: Record<DayPart, [number, number]> = { early: [300, 480], morning: [480, 720], afternoon: [720, 1020], evening: [1020, 1260], night: [1260, 1440] };
const REVISION_AFTER = [1, 3, 7];
const REVISION_MIN = [20, 15, 15];

// ---------------------------------------------------------------- free time
type Win = [number, number];

/** The part of the day the student can study: wake-up + 30 min to bed time - 30 min, without the work block and the hour on each side of it. */
export function freeWindows(r: Pick<Routine, 'wakeMin' | 'bedMin' | 'workStartMin' | 'workEndMin' | 'window'>): Win[] {
  const start = r.wakeMin + 30;
  const end = Math.min(1440, (r.bedMin <= r.wakeMin ? r.bedMin + 1440 : r.bedMin) - 30);
  let wins: Win[] = end > start ? [[start, end]] : [];
  if (r.workStartMin != null && r.workEndMin != null && r.workEndMin > r.workStartMin) {
    const a = r.workStartMin - 60, b = r.workEndMin + 60;
    wins = wins.flatMap(([s, e]): Win[] => (b <= s || a >= e ? [[s, e]] : [[s, Math.min(e, a)], [Math.max(s, b), e]].filter(([x, y]) => y > x) as Win[]));
  }
  wins = wins.filter(([s, e]) => e - s >= 20);
  const [ps, pe] = PART_RANGE[r.window];
  const mid = (ps + pe) / 2;
  const overlaps = (w: Win) => Math.min(w[1], pe) - Math.max(w[0], ps);
  // windows that overlap the preferred time of day come first (most overlap first), the rest by distance to it
  return wins.sort((x, y) => {
    const ox = overlaps(x), oy = overlaps(y);
    if (ox > 0 || oy > 0) return oy - ox || x[0] - y[0];
    return Math.abs((x[0] + x[1]) / 2 - mid) - Math.abs((y[0] + y[1]) / 2 - mid);
  });
}

// ---------------------------------------------------------------- ordering the syllabus
/** Subjects interleaved; inside a subject the weak topics (under 50% accuracy) first; a "focus" subject gets two topics per round, a "less" subject one every other round. */
export function orderItems(items: SyllabusItem[], bias: Record<string, number> = {}): SyllabusItem[] {
  const bySubject = new Map<string, SyllabusItem[]>();
  for (const it of items) bySubject.set(it.subjectCode, [...(bySubject.get(it.subjectCode) ?? []), it]);
  for (const [k, list] of bySubject) {
    const weak = list.filter((x) => x.accuracyPct != null && x.accuracyPct < 50);
    bySubject.set(k, [...weak, ...list.filter((x) => !weak.includes(x))]);
  }
  const out: SyllabusItem[] = [];
  for (let round = 0; out.length < items.length; round++) {
    for (const [k, list] of bySubject) {
      const b = bias[k] ?? 0;
      const take = b > 0 ? 2 : b < 0 ? (round % 2 === 0 ? 1 : 0) : 1;
      for (let i = 0; i < take && list.length; i++) out.push(list.shift()!);
    }
  }
  return out;
}

// ---------------------------------------------------------------- blocks
interface Block { key: string; type: TaskType; minutes: number; item?: SyllabusItem; part?: number; parts?: number; titleEn: string; titleHi: string; lastStudyPart?: boolean }

function itemBlocks(it: SyllabusItem, r: Routine, scale: number, cap: number): Block[] {
  const weakFactor = it.accuracyPct == null ? 1 : it.accuracyPct < 50 ? 1.25 : it.accuracyPct >= 75 ? 0.85 : 1;
  const total = clamp(five(it.baseMinutes * LEVEL_FACTOR[r.level] * weakFactor * scale), 30, 180);
  const parts = Math.max(1, Math.ceil(total / cap));
  const each = five(total / parts);
  const blocks: Block[] = [];
  for (let p = 1; p <= parts; p++) {
    blocks.push({ key: `${it.code}:study:${p}`, type: 'study', minutes: clamp(each, 15, cap), item: it, part: p, parts, lastStudyPart: p === parts, titleEn: `Study: ${it.nameEn}`, titleHi: `अध्ययन: ${it.nameHi}` });
  }
  blocks.push({ key: `${it.code}:practice`, type: 'practice', minutes: clamp(five(total * 0.3), 15, Math.min(cap, 45)), item: it, titleEn: `Practice questions: ${it.nameEn}`, titleHi: `अभ्यास प्रश्न: ${it.nameHi}` });
  return blocks;
}

/** First clock slot for each block inside the day's windows (in preference order). Returns what did not fit. */
function layout(blocks: Block[], wins: Win[], minStart: number, budget: number): { placed: Array<Block & { startMin: number }>; rest: Block[] } {
  const cursor = wins.map(([s, e]) => ({ at: Math.max(s, minStart), end: e }));
  const placed: Array<Block & { startMin: number }> = [];
  let used = 0;
  const rest = [...blocks];
  while (rest.length) {
    const b = rest[0];
    if (used > 0 && used + b.minutes > budget + 10) break;
    const slot = cursor.find((c) => c.end - c.at >= b.minutes);
    if (!slot) break;
    placed.push({ ...b, startMin: slot.at });
    slot.at += b.minutes + GAP;
    used += b.minutes;
    rest.shift();
    if (used >= budget - 5) break;
  }
  return { placed, rest };
}

// ---------------------------------------------------------------- the plan
export function generatePlan(input: GenInput): GenResult {
  const { today, routine: r } = input;
  const done = input.done ?? new Map<string, string>();
  const skipped = input.skipped ?? new Set<string>();
  const wins = freeWindows(r);
  const warnings: PlanWarning[] = [];
  const freePerDay = wins.reduce((n, [s, e]) => n + (e - s), 0);
  const budget = Math.min(Math.round(r.hoursPerDay * 60), freePerDay);
  const studyDay = (d: string) => r.studyDays.includes(dow(d));
  if (!r.studyDays.length || budget < 20) {
    warnings.push({ code: 'NO_FREE_TIME' });
    return { tasks: [], endDate: today, warnings, stats: { items: 0, studyDays: 0, plannedMinutes: 0, freeMinutesPerDay: freePerDay } };
  }
  if (budget < Math.round(r.hoursPerDay * 60) && r.workStartMin != null) warnings.push({ code: 'WORK_LEAVES_LITTLE_TIME', freeMinutes: freePerDay });
  const cap = clamp(five(Math.min(60, budget)), 20, 60);

  const lastDay = input.examDate ? addDays(input.examDate, -1) : addDays(today, MAX_HORIZON_DAYS);
  if (lastDay < today) {
    warnings.push({ code: 'EXAM_TOO_CLOSE' });
    return { tasks: [], endDate: today, warnings, stats: { items: input.items.length, studyDays: 0, plannedMinutes: 0, freeMinutesPerDay: freePerDay } };
  }
  const days: string[] = [];
  for (let d = today; d <= lastDay; d = addDays(d, 1)) if (studyDay(d)) days.push(d);
  const nextStudyDay = (d: string) => days.find((x) => x >= d);

  // items still to learn, in the order they will be studied
  const ordered = orderItems(input.items, input.bias);
  const todo = ordered;
  if (!todo.length) {
    warnings.push({ code: 'NO_SYLLABUS' });
    return { tasks: [], endDate: today, warnings, stats: { items: 0, studyDays: 0, plannedMinutes: 0, freeMinutesPerDay: freePerDay } };
  }

  // how much time the topics need against the days there are: scale study time down (never below half) when the exam is near
  const learnDays = input.examDate ? Math.max(1, Math.floor(days.length * 0.8)) : days.length;
  const need = (scale: number) => todo.reduce((n, it) => n + itemBlocks(it, r, scale, cap).filter((b) => !done.has(b.key) && !skipped.has(b.key)).reduce((m, b) => m + b.minutes, 0) * 1.2, 0);
  let scale = 1;
  if (input.examDate && need(1) > learnDays * budget) scale = clamp((learnDays * budget) / need(1), 0.5, 1);

  const tasks: GenTask[] = [];
  const queue: Block[] = [];
  let nextItem = 0;
  const refill = () => {
    while (nextItem < todo.length) {
      const it = todo[nextItem++];
      const blocks = itemBlocks(it, r, scale, cap).filter((b) => !done.has(b.key) && !skipped.has(b.key));
      if (blocks.length) { queue.push(...blocks); return true; }
    }
    return false;
  };
  const revisions: Array<{ due: string; block: Block }> = [];
  // revision for topics studied before this plan was (re)generated
  for (const it of ordered) {
    const studyDates = [...done.entries()].filter(([k]) => k.startsWith(`${it.code}:study:`)).map(([, v]) => v).sort();
    if (!studyDates.length) continue;
    if (itemBlocks(it, r, scale, cap).some((b) => b.type === 'study' && !done.has(b.key) && !skipped.has(b.key))) continue; // not finished yet
    const last = studyDates[studyDates.length - 1];
    REVISION_AFTER.forEach((gap, n) => {
      const key = `${it.code}:rev:${n + 1}`;
      if (done.has(key) || skipped.has(key)) return;
      const due = nextStudyDay(addDays(last, gap) < today ? today : addDays(last, gap)) ?? today;
      revisions.push({ due, block: { key, type: 'revision', minutes: Math.min(REVISION_MIN[n], cap), item: it, titleEn: `Revise: ${it.nameEn}`, titleHi: `दोहराएँ: ${it.nameHi}` } });
    });
  }

  // mock test: one per week on the last study day of that week (only when the day is long enough)
  const mockDay = new Set<string>();
  if (budget >= 90) {
    const byWeek = new Map<string, string[]>();
    for (const d of days) byWeek.set(weekKey(d), [...(byWeek.get(weekKey(d)) ?? []), d]);
    for (const list of byWeek.values()) if (list.length >= 3) mockDay.add(list[list.length - 1]);
  }
  const reviseFrom = input.examDate ? days[Math.max(0, Math.floor(days.length * 0.8))] : undefined; // last 20% of the days: no new topics
  let cycle = 0;
  const priorityItems = [...ordered].sort((a, b) => (a.accuracyPct ?? 60) - (b.accuracyPct ?? 60));
  let tailDays = 0;
  let moreItems = true;
  let lastUsed = today;
  const longestWin = Math.max(...wins.map(([s, e]) => e - s));

  for (const d of days) {
    const isToday = d === today;
    const minStart = isToday ? Math.ceil((input.nowMin + 5) / 5) * 5 : 0;
    const dayBlocks: Block[] = [];
    let spent = 0;
    // 1. revisions that fall due (at most a third of the day)
    const due = revisions.filter((x) => x.due <= d).sort((a, b) => a.due.localeCompare(b.due));
    for (const x of due) {
      if (spent + x.block.minutes > budget / 3 + 5) break;
      dayBlocks.push(x.block); spent += x.block.minutes;
      revisions.splice(revisions.indexOf(x), 1);
    }
    // 2. the weekly mock test, then a review of its mistakes
    if (mockDay.has(d) && !done.has(`mock:${weekKey(d)}`) && !skipped.has(`mock:${weekKey(d)}`)) {
      const m = Math.min(120, Math.floor((budget * 0.65) / 15) * 15, Math.floor((longestWin - 5) / 15) * 15);
      if (m >= 45) {
        dayBlocks.push({ key: `mock:${weekKey(d)}`, type: 'mock', minutes: m, titleEn: 'Full-length mock test', titleHi: 'पूर्ण-लंबाई मॉक टेस्ट' });
        spent += m;
        const rv = clamp(five(budget - spent), 0, 30);
        if (rv >= 15) { dayBlocks.push({ key: `mockreview:${weekKey(d)}`, type: 'revision', minutes: rv, titleEn: 'Review every wrong answer from the mock', titleHi: 'मॉक के हर गलत उत्तर की समीक्षा करें' }); spent += rv; }
      }
    }
    // 3. new topics (study, then practice) until the day is full
    const learning = !reviseFrom || d < reviseFrom;
    while (learning && spent < budget - 10) {
      if (!queue.length && !(moreItems && refill())) { moreItems = false; break; }
      const b = queue[0];
      if (spent + b.minutes > budget + 10) break;
      dayBlocks.push(queue.shift()!); spent += b.minutes;
    }
    // 4. nothing new left: cycle through the topics, weakest first
    while (spent < budget - 10 && (!learning || (!queue.length && !moreItems)) && priorityItems.length) {
      const it = priorityItems[cycle++ % priorityItems.length];
      const m = Math.min(25, cap);
      dayBlocks.push({ key: `${it.code}:cycle:${Math.floor((cycle - 1) / priorityItems.length) + 1}`, type: 'revision', minutes: m, item: it, titleEn: `Revise: ${it.nameEn}`, titleHi: `दोहराएँ: ${it.nameHi}` });
      spent += m;
      if (dayBlocks.length > 12) break;
    }
    if (!dayBlocks.length) { if (!moreItems && !queue.length && !revisions.length) break; continue; }

    // clock times
    const { placed, rest } = layout(dayBlocks, wins, minStart, budget);
    for (const b of rest.reverse()) {
      if (b.type === 'study' || b.type === 'practice') queue.unshift(b);
      else if (b.type === 'revision' && b.item && b.key.includes(':rev:')) revisions.push({ due: nextStudyDay(addDays(d, 1)) ?? d, block: b });
    }
    for (const p of placed) {
      tasks.push({ date: d, startMin: p.startMin, minutes: p.minutes, type: p.type, key: p.key, code: p.item?.code, subjectCode: p.item?.subjectCode, subjectEn: p.item?.subjectEn, subjectHi: p.item?.subjectHi, part: p.parts && p.parts > 1 ? p.part : undefined, parts: p.parts && p.parts > 1 ? p.parts : undefined, titleEn: p.titleEn, titleHi: p.titleHi, refKind: p.item?.refKind, refId: p.item?.refId });
      if (p.type === 'study' && p.lastStudyPart && p.item) {
        REVISION_AFTER.forEach((gap, n) => revisions.push({ due: nextStudyDay(addDays(d, gap)) ?? addDays(d, gap), block: { key: `${p.item!.code}:rev:${n + 1}`, type: 'revision', minutes: Math.min(REVISION_MIN[n], cap), item: p.item, titleEn: `Revise: ${p.item!.nameEn}`, titleHi: `दोहराएँ: ${p.item!.nameHi}` } }));
      }
    }
    if (placed.length) lastUsed = d;
    // without an exam date the plan ends a week after the syllabus is covered
    if (!input.examDate && !moreItems && !queue.length) { if (++tailDays >= 7) break; }
  }

  const left = queue.length ? new Set(queue.map((b) => b.item?.code)).size : 0;
  const unplanned = left + (moreItems ? todo.length - nextItem : 0);
  if (input.examDate && unplanned > 0) {
    const planned = days.length * budget;
    warnings.push({ code: 'LESS_TIME_THAN_SYLLABUS', itemsLeft: unplanned, extraHoursPerDay: Math.max(1, Math.ceil(((need(scale) - planned) / Math.max(1, days.length)) / 60)) });
  }
  tasks.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
  return { tasks, endDate: tasks.at(-1)?.date ?? lastUsed, warnings, stats: { items: input.items.length, studyDays: new Set(tasks.map((t) => t.date)).size, plannedMinutes: tasks.reduce((n, t) => n + t.minutes, 0), freeMinutesPerDay: freePerDay } };
}
