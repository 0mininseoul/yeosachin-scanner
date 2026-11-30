'use client';

import { useEffect, useState, useMemo } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { User } from '@supabase/supabase-js';

interface DbUser {
    id: string;
    email: string;
    provider: string;
    analysis_count: number;
    is_paid_user: boolean;
    is_unlimited: boolean;
    created_at: string;
    updated_at: string;
}

export function useAuth() {
    const [user, setUser] = useState<User | null>(null);
    const [dbUser, setDbUser] = useState<DbUser | null>(null);
    const [loading, setLoading] = useState(true);
    const supabase = useMemo(() => createClient(), []);

    useEffect(() => {
        let active = true;
        let authChanged = false;
        let currentUserId: string | undefined;
        let profileTimer: ReturnType<typeof setTimeout> | undefined;
        let profileRequest: AbortController | undefined;
        let unsubscribe: (() => void) | undefined;

        async function loadProfile(signal: AbortSignal) {
            try {
                const response = await fetch('/api/user/me', { signal });
                const profile = response.ok ? (await response.json()).user : null;
                if (!signal.aborted) setDbUser(profile);
            } catch {
                if (!signal.aborted) {
                    console.error('Failed to fetch user data');
                    setDbUser(null);
                }
            } finally {
                if (!signal.aborted) setLoading(false);
            }
        }

        function applyUser(nextUser: User | null) {
            clearTimeout(profileTimer);
            profileRequest?.abort();
            setUser(nextUser);
            if (currentUserId !== nextUser?.id) setDbUser(null);
            currentUserId = nextUser?.id;
            if (!nextUser) {
                setLoading(false);
                return;
            }

            // Supabase waits for auth listeners while holding its session lock.
            // Start the profile request on the next task so it cannot extend that lock.
            const controller = new AbortController();
            profileRequest = controller;
            profileTimer = setTimeout(() => void loadProfile(controller.signal), 0);
        }

        async function initializeAuth() {
            try {
                // Ignore the SDK's cached-session recovery before verifying the initial user.
                await supabase.auth.initialize();
                if (!active) return;

                const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
                    if (!active || event === 'INITIAL_SESSION') return;
                    authChanged = true;
                    applyUser(session?.user ?? null);
                });
                unsubscribe = subscription.unsubscribe;

                const { data, error } = await supabase.auth.getUser();
                if (active && !authChanged) applyUser(error ? null : data.user);
            } catch (error) {
                if (!active || authChanged) return;
                if (!(error instanceof DOMException && error.name === 'AbortError')) {
                    console.error('Failed to verify the current user');
                }
                applyUser(null);
            }
        }

        void initializeAuth();

        return () => {
            active = false;
            unsubscribe?.();
            clearTimeout(profileTimer);
            profileRequest?.abort();
        };
    }, [supabase.auth]);

    const signInWithKakao = async (redirectTo?: string) => {
        const { error } = await supabase.auth.signInWithOAuth({
            provider: 'kakao',
            options: {
                redirectTo: `${window.location.origin}/auth/callback${redirectTo ? `?next=${redirectTo}` : ''}`,
            },
        });
        if (error) throw error;
    };

    const signInWithGoogle = async (redirectTo?: string) => {
        const { error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: `${window.location.origin}/auth/callback${redirectTo ? `?next=${redirectTo}` : ''}`,
            },
        });
        if (error) throw error;
    };

    const signOut = async () => {
        const { error } = await supabase.auth.signOut();
        if (error) throw error;
    };

    return {
        user,
        dbUser,
        loading,
        signInWithKakao,
        signInWithGoogle,
        signOut,
    };
}
