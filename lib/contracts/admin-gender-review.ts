import { z } from 'zod';
import { MAX_DETAILED_MUTUAL_COUNT } from '@/lib/domain/analysis/plan-catalog';

export const genderReviewDecisionSchema = z.enum(['male', 'female', 'unknown']);
export type GenderReviewDecision = z.infer<typeof genderReviewDecisionSchema>;

const candidateIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);

const decisionRowSchema = z.object({
    candidateId: candidateIdSchema,
    decision: genderReviewDecisionSchema,
}).strict();

export const genderReviewSchema = z.object({
    editable: z.boolean(),
    editableCandidateIds: z.array(candidateIdSchema).max(MAX_DETAILED_MUTUAL_COUNT),
    bundleVersion: z.number().int().positive().nullable(),
    revision: z.number().int().nonnegative(),
    savedAt: z.string().datetime({ offset: true }).nullable(),
    decisions: z.array(decisionRowSchema).max(MAX_DETAILED_MUTUAL_COUNT),
}).strict();
export type GenderReview = z.infer<typeof genderReviewSchema>;

export const saveGenderReviewSchema = z.object({
    bundleVersion: z.number().int().positive().max(100_000),
    expectedRevision: z.number().int().nonnegative().max(2_147_483_646),
    changes: z.array(decisionRowSchema).min(1).max(MAX_DETAILED_MUTUAL_COUNT),
}).strict().refine(input => (
    new Set(input.changes.map(row => row.candidateId)).size === input.changes.length
));
