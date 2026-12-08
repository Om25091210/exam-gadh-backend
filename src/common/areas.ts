import { z } from 'zod';

/** Syllabus areas used to group notes and subject-wise tests (the same five boxes in the app's Test tab). */
export const AREAS = ['indian_gs', 'cg_gs', 'maths', 'reasoning', 'language'] as const;
export type Area = (typeof AREAS)[number];
export const areaSchema = z.enum(AREAS);
