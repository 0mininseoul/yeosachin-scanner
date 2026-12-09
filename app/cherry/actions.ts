'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';

/** Supabase's session cookies (sb-<project>-auth-token, split into .0, .1 when large). */
const AUTH_COOKIE = /^sb-[a-z0-9]+-auth-token(?:\.\d+)?$/;

/** Signs out this browser only; the member's other devices stay signed in. Back to the Cherry landing either way. */
export async function signOutOfCherry() {
    const supabase = await createClient();
    const { error } = await supabase.auth.signOut({ scope: 'local' }).catch((caught: unknown) => ({ error: caught }));
    // The auth server can fail before the client drops the session; this browser is signed out regardless.
    if (error) {
        const cookieStore = await cookies();
        for (const { name } of cookieStore.getAll()) if (AUTH_COOKIE.test(name)) cookieStore.delete(name);
    }
    redirect('/cherry');
}
