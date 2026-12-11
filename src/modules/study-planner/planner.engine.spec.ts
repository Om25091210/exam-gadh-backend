import { addDays, dow, freeWindows, generatePlan, GenInput, orderItems, Routine, SyllabusItem } from './planner.engine';

const item = (code: string, subject: string, extra: Partial<SyllabusItem> = {}): SyllabusItem => ({ code, subjectCode: subject, subjectEn: subject, subjectHi: subject, nameEn: `Topic ${code}`, nameHi: `टॉपिक ${code}`, baseMinutes: 90, accuracyPct: null, refKind: 'topic', refId: code, ...extra });
const items = [item('a1', 'A'), item('a2', 'A'), item('a3', 'A'), item('b1', 'B'), item('b2', 'B'), item('c1', 'C')];
const routine: Routine = { hoursPerDay: 4, studyDays: [1, 2, 3, 4, 5, 6], wakeMin: 6 * 60, bedMin: 23 * 60, window: 'evening', level: 'intermediate' };
const base = (o: Partial<GenInput> = {}): GenInput => ({ today: '2026-12-14', nowMin: 0, routine, items, ...o }); // a Monday

describe('free time', () => {
  it('starts 30 minutes after waking and ends 30 minutes before bed', () => {
    expect(freeWindows({ ...routine })).toEqual([[390, 1350]]);
  });
  it('keeps the job and one hour on each side free of study', () => {
    const w = freeWindows({ ...routine, workStartMin: 9 * 60, workEndMin: 17 * 60 });
    expect(w).toEqual([[18 * 60, 1350], [390, 8 * 60]]);
  });
  it('tries the preferred time of day first', () => {
    expect(freeWindows({ ...routine, window: 'morning', workStartMin: 9 * 60, workEndMin: 17 * 60 })[0]).toEqual([390, 480]);
  });
});

describe('plan', () => {
  it('is the same every time', () => {
    expect(generatePlan(base())).toEqual(generatePlan(base()));
  });
  it('studies only on chosen days, never in the work block or its buffer, and within waking hours', () => {
    const r = { ...routine, studyDays: [1, 3, 5], workStartMin: 9 * 60, workEndMin: 17 * 60 };
    const { tasks } = generatePlan(base({ routine: r }));
    expect(tasks.length).toBeGreaterThan(10);
    for (const t of tasks) {
      expect([1, 3, 5]).toContain(dow(t.date));
      const end = t.startMin + t.minutes;
      expect(end <= 8 * 60 || t.startMin >= 18 * 60).toBe(true);
      expect(t.startMin).toBeGreaterThanOrEqual(r.wakeMin + 30);
      expect(end).toBeLessThanOrEqual(r.bedMin - 30);
    }
  });
  it('never overlaps two tasks on a day and stays near the daily hours', () => {
    const { tasks } = generatePlan(base());
    const byDay = new Map<string, typeof tasks>();
    for (const t of tasks) byDay.set(t.date, [...(byDay.get(t.date) ?? []), t]);
    for (const list of byDay.values()) {
      const sorted = [...list].sort((a, b) => a.startMin - b.startMin);
      sorted.forEach((t, i) => { if (i) expect(t.startMin).toBeGreaterThanOrEqual(sorted[i - 1].startMin + sorted[i - 1].minutes); });
      expect(list.reduce((n, t) => n + t.minutes, 0)).toBeLessThanOrEqual(4 * 60 + 10);
    }
  });
  it('mixes subjects and puts study before practice for a topic', () => {
    const { tasks } = generatePlan(base());
    const first = tasks.filter((t) => t.date === '2026-12-14' && (t.type === 'study' || t.type === 'practice'));
    expect(new Set(first.map((t) => t.subjectCode)).size).toBeGreaterThan(1);
    const a1 = tasks.filter((t) => t.code === 'a1' && (t.type === 'study' || t.type === 'practice')).map((t) => t.type);
    expect(a1[a1.length - 1]).toBe('practice');
  });
  it('revises each topic after 1, 3 and 7 days (on study days)', () => {
    const { tasks } = generatePlan(base());
    const study = tasks.filter((t) => t.code === 'a1' && t.type === 'study').at(-1)!;
    const rev = tasks.filter((t) => t.key.startsWith('a1:rev:')).map((t) => t.date);
    expect(rev).toHaveLength(3);
    [1, 3, 7].forEach((gap, i) => {
      let want = addDays(study.date, gap);
      while (![1, 2, 3, 4, 5, 6].includes(dow(want))) want = addDays(want, 1);
      expect(rev[i] >= want).toBe(true);
    });
  });
  it('plans one mock test a week', () => {
    const { tasks } = generatePlan(base({ items: Array.from({ length: 30 }, (_, i) => item(`t${i}`, ['A', 'B'][i % 2])) }));
    const mocks = tasks.filter((t) => t.type === 'mock');
    expect(mocks.length).toBeGreaterThanOrEqual(3);
    expect(new Set(mocks.map((m) => m.key)).size).toBe(mocks.length);
  });
  it('gives focus subjects more topics early and weak topics first', () => {
    const o = orderItems(items, { B: 1 });
    expect(o.slice(0, 4).map((x) => x.code)).toEqual(['a1', 'b1', 'b2', 'c1']);
    const weak = orderItems([item('x1', 'A'), item('x2', 'A', { accuracyPct: 30 })]);
    expect(weak[0].code).toBe('x2');
  });
  it('fits the syllabus before the exam, and warns when there is not enough time', () => {
    const many = Array.from({ length: 80 }, (_, i) => item(`m${i}`, ['A', 'B', 'C'][i % 3]));
    const tight = generatePlan(base({ items: many, examDate: '2026-12-28' }));
    expect(tight.endDate <= '2026-12-27').toBe(true);
    expect(tight.warnings.some((w) => w.code === 'LESS_TIME_THAN_SYLLABUS')).toBe(true);
    const roomy = generatePlan(base({ examDate: '2027-03-01' }));
    expect(roomy.warnings).toEqual([]);
    expect(roomy.endDate <= '2027-02-28').toBe(true);
  });
  it('keeps finished tasks out of the rebuilt plan and revises what was studied', () => {
    const first = generatePlan(base());
    const doneTasks = first.tasks.filter((t) => t.date === '2026-12-14');
    const done = new Map(doneTasks.map((t) => [t.key, t.date]));
    const again = generatePlan(base({ today: '2026-12-16', done }));
    expect(again.tasks.every((t) => !done.has(t.key))).toBe(true);
    expect(again.tasks.every((t) => t.date >= '2026-12-16')).toBe(true);
    const studiedTopics = new Set(doneTasks.filter((t) => t.type === 'study' && (t.part ?? 1) === (t.parts ?? 1)).map((t) => t.code));
    for (const code of studiedTopics) expect(again.tasks.some((t) => t.key.startsWith(`${code}:rev:`))).toBe(true);
  });
  it('does not plan time that has already passed today', () => {
    const { tasks } = generatePlan(base({ nowMin: 19 * 60 }));
    expect(tasks.filter((t) => t.date === '2026-12-14').every((t) => t.startMin >= 19 * 60 + 5)).toBe(true);
  });
  it('reports no free time, no syllabus and an exam that is too close', () => {
    expect(generatePlan(base({ routine: { ...routine, wakeMin: 600, bedMin: 660 } })).warnings).toEqual([{ code: 'NO_FREE_TIME' }]);
    expect(generatePlan(base({ items: [] })).warnings).toEqual([{ code: 'NO_SYLLABUS' }]);
    expect(generatePlan(base({ examDate: '2026-12-14' })).warnings).toEqual([{ code: 'EXAM_TOO_CLOSE' }]);
  });
});
