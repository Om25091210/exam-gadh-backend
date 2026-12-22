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
