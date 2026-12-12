import { z } from 'zod';

/** Syllabus areas used to group notes and subject-wise tests (the same five boxes in the app's Test tab). */
export const AREAS = ['indian_gs', 'cg_gs', 'maths', 'reasoning', 'language'] as const;
export type Area = (typeof AREAS)[number];
export const areaSchema = z.enum(AREAS);

/** Mains notes tabs: one per written paper (the order of the CGPSC Mains scheme). Subjects only; topics and tests keep the five boxes above. */
export const MAINS_AREAS = ['mains_p1', 'mains_p2', 'mains_p3', 'mains_p4', 'mains_p5', 'mains_p6', 'mains_p7'] as const;
export const noteAreaSchema = z.enum([...AREAS, ...MAINS_AREAS]);
