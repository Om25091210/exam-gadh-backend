import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { NotificationJobs } from '../src/modules/notifications/notification-jobs';
import { PrismaService } from '../src/prisma/prisma.service';
import { baseTaxonomy } from './fixtures';
import { bearer, createApp, FakeClock, login, resetDb } from './helpers';

describe('self-serve study planner', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: FakeClock;
  beforeAll(async () => ({ app, prisma, clock } = await createApp()));
  afterAll(() => app.close());
  beforeEach(async () => {
    // 2026-12-14 (Monday) 06:00 IST
    clock.set(new Date('2026-12-14T00:30:00Z'));
    await resetDb(prisma);
    await baseTaxonomy(prisma);
    await prisma.exam.update({ where: { id: 'cgpsc' }, data: { hasMains: true } });
    await prisma.topic.updateMany({ data: { area: 'indian_gs' } });
    for (let i = 3; i <= 8; i++) await prisma.topic.create({ data: { code: `T${i}`, subjectCode: 'S1', nameEn: `Topic T${i}`, nameHi: `टॉपिक T${i}`, area: 'indian_gs', sort: i } });
    await prisma.subject.create({ data: { code: 'MAINS1', nameEn: 'Mains book', nameHi: 'मुख्य पुस्तक', examId: 'cgpsc', stage: 'mains', lang: 'hi', category: 'book' } });
    await prisma.note.create({ data: { id: 'm1', subjectCode: 'MAINS1', titleEn: 'Chapter 1', titleHi: 'अध्याय 1', sections: [{ anchor: 'a', hi: { title: 'x', blocks: [{ t: 'p', x: 'y'.repeat(6000) }] } }], published: true } });
  });
  const http = () => request(app.getHttpServer());
  async function student(sub = 'stu') {
    const r = await login(app, sub, `device-${sub}-1`, 'android', 'Asha Verma');
    return { h: bearer(r.body.accessToken), id: r.body.user.id as string };
  }
  const body = (o: Record<string, unknown> = {}) => ({ examId: 'cgpsc', stage: 'prelims', hoursPerDay: 3, studyDays: [1, 2, 3, 4, 5, 6], wakeMin: 360, bedMin: 1380, window: 'evening', level: 'intermediate', examDate: '2027-02-01', ...o });

  it('offers the stages that exist for the exam (prelims always, mains only when the exam has it)', async () => {
    const s = await student();
    const o = (await http().get('/v1/planner/options').set(s.h).expect(200)).body;
    expect(o.exams[0].id).toBe('cgpsc');
    expect(o.exams[0].stages.map((x: { stage: string }) => x.stage)).toEqual(['prelims', 'mains']);
    await prisma.exam.update({ where: { id: 'cgpsc' }, data: { hasMains: false } });
    const o2 = (await http().get('/v1/planner/options').set(s.h).expect(200)).body;
    expect(o2.exams[0].stages.map((x: { stage: string }) => x.stage)).toEqual(['prelims']);
    await http().post('/v1/planner').set(s.h).send(body({ stage: 'mains' })).expect(400);
  });

  it('has no plan until one is made, then plans around a job with an hour free on each side', async () => {
    const s = await student();
    expect((await http().get('/v1/planner').set(s.h).expect(200)).body).toEqual({ plan: null });
    const r = (await http().post('/v1/planner').set(s.h).send(body({ workStartMin: 600, workEndMin: 1080 })).expect(201)).body;
    expect(r.plan).toMatchObject({ examId: 'cgpsc', stage: 'prelims', workStartMin: 600, workEndMin: 1080, wakeMin: 360 });
    const tasks = (await prisma.userStudyTask.findMany({ where: { userId: s.id } }));
    expect(tasks.length).toBeGreaterThan(10);
    for (const t of tasks) {
      const end = t.startMin + t.minutes;
      expect(end <= 540 || t.startMin >= 1140).toBe(true); // 09:00 / 19:00
      expect(t.startMin).toBeGreaterThanOrEqual(390);
      expect(end).toBeLessThanOrEqual(1350);
    }
    expect(r.todayTasks.every((t: { startMin: number }) => t.startMin >= 365)).toBe(true);
  });

  it('keeps one active plan, and mains plans use the mains notes', async () => {
    const s = await student();
    await prisma.plan.create({ data: { id: 'pro', nameEn: 'Pro', nameHi: 'Pro', prices: { '3': 399 } } });
    await prisma.entitlement.create({ data: { userId: s.id, planId: 'pro', endsAt: new Date(Date.now() + 86_400_000), source: 'admin' } });
    await http().post('/v1/planner').set(s.h).send(body()).expect(201);
    const m = (await http().post('/v1/planner').set(s.h).send(body({ stage: 'mains' })).expect(201)).body;
    expect(m.plan.stage).toBe('mains');
    expect(await prisma.userStudyPlan.count({ where: { userId: s.id, status: 'active' } })).toBe(1);
    expect(await prisma.userStudyTask.count({ where: { userId: s.id, titleEn: { contains: 'Chapter 1' }, plan: { status: 'active' } } })).toBeGreaterThan(0);
  });

  it('validates the routine', async () => {
    const s = await student();
    await http().post('/v1/planner').set(s.h).send(body({ workStartMin: 600 })).expect(400);
    await http().post('/v1/planner').set(s.h).send(body({ workStartMin: 700, workEndMin: 600 })).expect(400);
    await http().post('/v1/planner').set(s.h).send(body({ bedMin: 400 })).expect(400);
    await http().post('/v1/planner').set(s.h).send(body({ examDate: '2026-12-01' })).expect(400);
    await http().post('/v1/planner').set(s.h).send(body({ studyDays: [] })).expect(400);
  });

  it('ticks tasks off, tracks progress and keeps finished work when the plan is edited', async () => {
    const s = await student();
    const r = (await http().post('/v1/planner').set(s.h).send(body())).body;
    const first = r.todayTasks[0];
    const d = (await http().post(`/v1/planner/tasks/${first.id}/done`).set(s.h).expect(200)).body;
    expect(d.progress.done).toBe(1);
    expect(d.progress.doneToday).toBe(1);
    const edited = (await http().patch('/v1/planner').set(s.h).send({ hoursPerDay: 2, subjectBias: { S1: 1 } }).expect(200)).body;
    expect(edited.plan.hoursPerDay).toBe(2);
    expect(edited.progress.done).toBe(1);
    expect(await prisma.userStudyTask.count({ where: { userId: s.id, key: (await prisma.userStudyTask.findUniqueOrThrow({ where: { id: first.id } })).key } })).toBe(1);
    await http().post(`/v1/planner/tasks/${first.id}/undo`).set(s.h).expect(200);
    // someone else cannot touch my task
    const other = await student('other');
    await http().post(`/v1/planner/tasks/${first.id}/done`).set(other.h).expect(404);
  });

  it('re-plans missed tasks onto later days', async () => {
    const s = await student();
    await http().post('/v1/planner').set(s.h).send(body()).expect(201);
    const before = await prisma.userStudyTask.count({ where: { userId: s.id, date: '2026-12-14' } });
    expect(before).toBeGreaterThan(0);
    clock.set(new Date('2026-12-16T00:30:00Z')); // two days later, nothing done
    const m = (await http().get('/v1/planner').set(s.h).expect(200)).body;
    expect(m.progress.missed).toBeGreaterThan(0);
    const r = (await http().post('/v1/planner/reschedule').set(s.h).expect(200)).body;
    expect(r.progress.missed).toBe(0);
    expect(await prisma.userStudyTask.count({ where: { userId: s.id, date: { lt: '2026-12-16' } } })).toBe(0);
  });

  it('moves a task, but not into work time', async () => {
    const s = await student();
    const r = (await http().post('/v1/planner').set(s.h).send(body({ workStartMin: 600, workEndMin: 1080 })).expect(201)).body;
    const t = r.todayTasks[0];
    await http().put(`/v1/planner/tasks/${t.id}/move`).set(s.h).send({ date: '2026-12-15', startMin: 700 }).expect(400);
    const ok = (await http().put(`/v1/planner/tasks/${t.id}/move`).set(s.h).send({ date: '2026-12-15', startMin: 1200 }).expect(200)).body;
    expect(ok.plan).toBeTruthy();
    expect((await prisma.userStudyTask.findUniqueOrThrow({ where: { id: t.id } })).date).toBe('2026-12-15');
  });

  it('shows the calendar, subjects and a "time to study" reminder only to its owner', async () => {
    const s = await student();
    const other = await student('other');
    await http().post('/v1/planner').set(s.h).send(body({ hoursPerDay: 3 })).expect(201);
    const cal = (await http().get('/v1/planner/calendar?month=2026-12').set(s.h).expect(200)).body;
    expect(cal.days.length).toBeGreaterThan(5);
    const subj = (await http().get('/v1/planner/subjects').set(s.h).expect(200)).body;
    expect(subj.subjects[0]).toMatchObject({ subjectCode: 'S1', bias: 0 });
    const task = await prisma.userStudyTask.findFirstOrThrow({ where: { userId: s.id, date: '2026-12-14' }, orderBy: { startMin: 'asc' } });
    clock.set(new Date(Date.UTC(2026, 11, 14, 0, 0) + (task.startMin - 330 - 2) * 60_000)); // 2 minutes before it starts (IST)
    const jobs = app.get(NotificationJobs);
    expect(await jobs.studyTime()).toBe(1);
    expect(await jobs.studyTime()).toBe(0); // never twice
    const mine = (await http().get('/v1/notifications').set(s.h).expect(200)).body;
    expect(JSON.stringify(mine)).toContain('study_time');
    const theirs = (await http().get('/v1/notifications').set(other.h).expect(200)).body;
    expect(JSON.stringify(theirs)).not.toContain('study_time');
  });

  it('can switch reminders off', async () => {
    const s = await student();
    await http().post('/v1/planner').set(s.h).send(body({ remindersOn: false })).expect(201);
    const task = await prisma.userStudyTask.findFirstOrThrow({ where: { userId: s.id, date: '2026-12-14' }, orderBy: { startMin: 'asc' } });
    clock.set(new Date(Date.UTC(2026, 11, 14, 0, 0) + (task.startMin - 330) * 60_000));
    expect(await app.get(NotificationJobs).studyTime()).toBe(0);
  });

  it('free students plan once with one change; premium students get 5 plans and 3 changes each', async () => {
    const s = await student();
    const made = (await http().post('/v1/planner').set(s.h).send(body()).expect(201)).body;
    expect(made.limits).toMatchObject({ premium: false, plansUsed: 1, plansMax: 1, editsUsed: 0, editsMax: 1 });
    await http().patch('/v1/planner').set(s.h).send({ hoursPerDay: 2 }).expect(200);
    const blocked = await http().patch('/v1/planner').set(s.h).send({ hoursPerDay: 5 }).expect(403);
    expect(blocked.body.error.code).toBe('EDIT_LIMIT_REACHED');
    // deleting does not give the free plan back
    await http().delete('/v1/planner').set(s.h).expect(200);
    expect((await http().post('/v1/planner').set(s.h).send(body()).expect(403)).body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect((await http().get('/v1/planner/options').set(s.h).expect(200)).body.limits).toMatchObject({ plansUsed: 1, plansMax: 1 });

    await prisma.plan.create({ data: { id: 'pro', nameEn: 'Pro', nameHi: 'Pro', prices: { '3': 399 } } });
    await prisma.entitlement.create({ data: { userId: s.id, planId: 'pro', endsAt: new Date(Date.now() + 86_400_000), source: 'admin' } });
    for (let i = 0; i < 4; i++) await http().post('/v1/planner').set(s.h).send(body()).expect(201);
    expect((await http().post('/v1/planner').set(s.h).send(body()).expect(403)).body.error.code).toBe('PLAN_LIMIT_REACHED');
    for (let i = 0; i < 3; i++) await http().patch('/v1/planner').set(s.h).send({ hoursPerDay: 2 + i }).expect(200);
    expect((await http().patch('/v1/planner').set(s.h).send({ hoursPerDay: 9 }).expect(403)).body.error.code).toBe('EDIT_LIMIT_REACHED');
  });

  it('plans the mains stage from the official syllabus when it is loaded, and serves it paper by paper', async () => {
    const s = await student();
    const base = { examId: 'cgpsc', stage: 'mains', paperCode: 'MAINS_P3', paperNo: 3, paperEn: 'Paper 3: GS I', paperHi: 'प्रश्न-पत्र 3', marks: 200, minutes: 180, partNo: 1, partEn: 'History', partHi: 'इतिहास' };
    await prisma.syllabusUnit.createMany({ data: [
      { ...base, code: 'P3-1a', nameEn: 'Ancient India', nameHi: 'प्राचीन भारत', detailEn: 'Indus, Vedic', detailHi: 'सिंधु, वैदिक', studyMin: 120, sort: 1 },
      { ...base, code: 'P3-1b', nameEn: 'Medieval India', nameHi: 'मध्यकालीन भारत', studyMin: 90, sort: 2 },
    ] });
    await prisma.subject.create({ data: { code: 'MAINS3HI', nameEn: 'Mains 3', nameHi: 'मुख्य 3', examId: 'cgpsc', stage: 'mains', lang: 'hi' } });
    await prisma.note.create({ data: { id: 'm3', subjectCode: 'MAINS3HI', titleEn: 'x', titleHi: 'x', sections: [], published: true } });
    const syl = (await http().get('/v1/syllabus').query({ examId: 'cgpsc', stage: 'mains' }).set(s.h).expect(200)).body;
    expect(syl.papers).toHaveLength(1);
    expect(syl.papers[0]).toMatchObject({ paperCode: 'MAINS_P3', notesCode: 'MAINS3HI' });
    expect(syl.papers[0].parts[0].units.map((u: { code: string }) => u.code)).toEqual(['P3-1a', 'P3-1b']);
    const r = (await http().post('/v1/planner').set(s.h).send(body({ stage: 'mains' })).expect(201)).body;
    expect(r.plan.stage).toBe('mains');
    const titles = (await prisma.userStudyTask.findMany({ where: { userId: s.id, type: 'study' }, select: { titleEn: true, subjectCode: true, refKind: true } }));
    expect(titles.every((t) => t.subjectCode === 'MAINS_P3' && t.refKind === 'syllabus')).toBe(true);
    expect(titles.some((t) => t.titleEn.includes('History'))).toBe(true);
    expect(titles.some((t) => t.titleEn.includes('Ancient India'))).toBe(false); // subject level, not chapter level
    expect(await prisma.userStudyTask.count({ where: { userId: s.id, titleEn: { contains: 'Chapter 1' } } })).toBe(0); // notes chapters are not used
  });

  it('plans the prelims stage from the official subjects (one item per subject)', async () => {
    const s = await student();
    const base = { examId: 'cgpsc', stage: 'prelims', paperCode: 'PRE_GS', paperNo: 1, paperEn: 'Paper 1: GS', paperHi: 'प्रश्न-पत्र 1', marks: 200, minutes: 120, partNo: 1, partEn: 'General Studies', partHi: 'सामान्य अध्ययन' };
    await prisma.syllabusUnit.createMany({ data: [
      { ...base, code: 'PRE-GS1', nameEn: 'History of India', nameHi: 'भारत का इतिहास', studyMin: 200, sort: 1 },
      { ...base, code: 'PRE-GS2', nameEn: 'Indian Economy', nameHi: 'भारत की अर्थव्यवस्था', studyMin: 170, sort: 2 },
    ] });
    const r = (await http().post('/v1/planner').set(s.h).send(body({ stage: 'prelims' })).expect(201)).body;
    expect(r.plan.stage).toBe('prelims');
    const tasks = await prisma.userStudyTask.findMany({ where: { userId: s.id, type: 'study' }, select: { titleEn: true, subjectCode: true, refKind: true } });
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((t) => t.refKind === 'syllabus' && ['PRE-GS1', 'PRE-GS2'].includes(t.subjectCode ?? ''))).toBe(true);
    const subj = (await http().get('/v1/planner/subjects').set(s.h).expect(200)).body;
    expect(JSON.stringify(subj)).toContain('Indian Economy');
  });
});
