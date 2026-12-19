export const CHERRY_CONTACT_EMAIL = 'contact@ascentum.co.kr';

/** 010-****-3483; null for a number in any other shape, so a whole number is never shown by accident. */
export function maskedCherryPhone(phone: string | null): string | null {
    const parts = phone?.match(/^\+82(\d{2})\d{4}(\d{4})$/);
    return parts ? `0${parts[1]}-****-${parts[2]}` : null;
}

/**
 * The 문의하기 mail, already saying who writes: the sender's address is often not the one they signed up with.
 * The console finds a member by the whole email or by the last four digits. The member can edit the text, so it
 * identifies, it does not prove.
 */
export function cherryContactMail(member: { email: string | null; phone: string | null }): string {
    const phone = maskedCherryPhone(member.phone);
    const identity = [member.email ? `가입 이메일: ${member.email}` : null, phone ? `휴대폰 번호: ${phone}` : null].filter(line => line !== null);
    const body = ['문의 내용을 적어 주세요.', '', '', '',
        ...(identity.length > 0 ? ['----------', ...identity, '(회원 확인에 필요하니 지우지 말아 주세요)'] : [])].join('\r\n');
    return `mailto:${CHERRY_CONTACT_EMAIL}?subject=${encodeURIComponent('[체리] 문의')}&body=${encodeURIComponent(body)}`;
}
