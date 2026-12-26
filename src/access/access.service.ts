import { Injectable } from '@nestjs/common';
import { AccessLevel } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  /** Active paid entitlement covering `examId` (a plan with no exams covers every exam). */
  async hasPaidAccess(userId: string, examId?: string): Promise<boolean> {
    const now = new Date();
    const count = await this.prisma.entitlement.count({
      where: {
        userId,
        revokedAt: null,
        startsAt: { lte: now },
        endsAt: { gt: now },
        ...(examId
          ? { plan: { OR: [{ exams: { none: {} } }, { exams: { some: { examId } } }] } }
          : {}),
      },
    });
    return count > 0;
  }

  async canAccess(userId: string, level: AccessLevel, examId?: string): Promise<boolean> {
    return level === AccessLevel.free || this.hasPaidAccess(userId, examId);
  }

  /** Which of these tests this student has bought one by one (pay-per-test). */
  async boughtTests(userId: string, testIds: string[]): Promise<Set<string>> {
    if (testIds.length === 0) return new Set();
    const rows = await this.prisma.testPurchase.findMany({ where: { userId, testId: { in: testIds } }, select: { testId: true } });
    return new Set(rows.map((r) => r.testId));
  }

  /** Whether this student may start the test: bought it, or (for a plan-only test) has a plan covering its exam. */
  async canOpenTest(userId: string, t: { id: string; access: AccessLevel; examId: string; pricePaise?: number | null }): Promise<boolean> {
    if (t.pricePaise) return (await this.boughtTests(userId, [t.id])).has(t.id);
    return this.canAccess(userId, t.access, t.examId);
  }

  /**
   * Whether a test is closed to this student. A test with its own price is opened only by buying it (a premium plan does not unlock it);
   * any other paid test is opened by a plan.
   */
  isLocked(t: { access: AccessLevel; pricePaise?: number | null }, paid: boolean, bought: boolean): boolean {
    return t.pricePaise ? !bought : t.access === AccessLevel.paid && !paid;
  }

  /**
   * The exam a request is about: the one asked for, else the exam the student chose in their profile (null = they have not
   * chosen yet, so nothing is filtered). This is how every list in the app follows the student's exam without each screen asking.
   */
  async examFor(userId: string, explicit?: string | null): Promise<string | undefined> {
    if (explicit) return explicit;
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { targetExam: true } });
    return u?.targetExam ?? undefined;
  }
}
