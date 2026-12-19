import { cookies } from 'next/headers';
import type { createClient } from './server';

/** Supabase's session cookies (sb-<project>-auth-token, split into .0, .1 when large). */
const AUTH_COOKIE = /^sb-[a-z0-9]+-auth-token(?:\.\d+)?$/;

/** Signs this browser out, and only it: the member's other devices keep their own sessions. */
export async function signOutHere(supabase: Awaited<ReturnType<typeof createClient>>): Promise<void> {
    const { error } = await supabase.auth.signOut({ scope: 'local' }).catch((caught: unknown) => ({ error: caught }));
    // The auth server can fail before the client drops the session; this browser is signed out regardless.
    if (!error) return;
    const cookieStore = await cookies();
    for (const { name } of cookieStore.getAll()) if (AUTH_COOKIE.test(name)) cookieStore.delete(name);
}
