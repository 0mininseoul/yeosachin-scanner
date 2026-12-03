import { createHash } from 'node:crypto';

export function analysisV2CandidateId(username: string): string {
    const normalized = username.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9._]{1,30}$/.test(normalized)) {
        throw new Error('ANALYSIS_V2_STAGE_INVALID_USERNAME');
    }
    return `candidate:${createHash('sha256').update(
        `analysis-v2-candidate-id-v1\n${normalized}`,
        'utf8'
    ).digest('hex').slice(0, 40)}`;
}
