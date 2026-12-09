'use server';

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';

/** Signs out this browser only; the member's other devices stay signed in. Back to the Cherry landing either way. */
export async function signOutOfCherry() {
    const supabase = await createClient();
    await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
    redirect('/cherry');
}
