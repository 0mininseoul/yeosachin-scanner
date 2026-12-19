/** What the last sheet of 회원 탈퇴 offers (owner's wording, 2026-12-19). The words themselves are what is stored. */
export const CHERRY_WITHDRAWAL_REASONS = [
    '궁금한 게 다 풀렸어요',
    '등록할 사람이 없어요',
    '애인이 맞팔 변화가 별로 없어요',
    '결과가 정확하지 않은 것 같아요',
    '가격이 부담돼요',
    '상대방이 알게 될까 봐 걱정돼요',
] as const;

/** The same limit as cherry_withdrawal_reasons.reason. */
export const CHERRY_WITHDRAWAL_REASON_MAX_LENGTH = 500;
