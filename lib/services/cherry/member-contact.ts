/**
 * What the console reads about a member. Leaving erases the name, email and phone number from the account, except
 * that a member who left with a running subscription keeps them in cherry_withdrawn_contacts until the operator is
 * done (migration 20261219100000), so both places are read together.
 */
export const CHERRY_MEMBER_COLUMNS = 'email, name, nickname, phone_number_normalized, lifecycle, cherry_withdrawn_contacts(name, email, phone_number_normalized)';

export interface CherryMemberContact {
    name: string | null; nickname: string | null; email: string | null; phone: string | null;
    /** The member left (회원 탈퇴). */
    withdrawn: boolean;
}

/** What finalize_account_deletion_database_v2 leaves in the unique email column. */
const ERASED_EMAIL = /^retired\+[0-9a-f]{32}@deleted\.invalid$/;

const one = (value: unknown) => (Array.isArray(value) ? value[0] : value) as Record<string, unknown> | null | undefined;
const filled = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;

/** Reads an embedded `users(${CHERRY_MEMBER_COLUMNS})` row; a read with fewer columns leaves the rest null. */
export function cherryMemberContact(user: unknown): CherryMemberContact {
    const account = one(user);
    const kept = one(account?.cherry_withdrawn_contacts);
    const email = filled(account?.email);
    return {
        name: filled(account?.name) ?? filled(kept?.name),
        nickname: filled(account?.nickname),
        email: email && !ERASED_EMAIL.test(email) ? email : filled(kept?.email),
        phone: filled(account?.phone_number_normalized) ?? filled(kept?.phone_number_normalized),
        withdrawn: account?.lifecycle === 'retired',
    };
}

/** A list's 회원 cell, which always has something to show; null only where no member is attached. */
export function cherryMemberCell(user: unknown): { email: string; name: string | null; phone: string | null; withdrawn: boolean } | null {
    if (!one(user)) return null;
    const { name, email, phone, withdrawn } = cherryMemberContact(user);
    return { email: email ?? '탈퇴한 회원', name, phone, withdrawn };
}
