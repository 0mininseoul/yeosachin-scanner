'use server';

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { signOutHere } from '@/lib/supabase/sign-out-here';

/** Signs out this browser only; the member's other devices stay signed in. Back to the Cherry landing either way. */
export async function signOutOfCherry() {
    await signOutHere(await createClient());
    redirect('/cherry');
}
