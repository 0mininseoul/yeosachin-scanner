import 'server-only';

import { supabaseAdmin } from '@/lib/supabase/admin';
import { formatKst } from '@/lib/services/identity/kakao-signup-discord';

// Operator ping for a new result-screen feedback ("결과가 정확하지 않나요?").
// It names who wrote it and which reading, never the feedback text itself:
// the body stays in result_feedback and is read from the admin console.

const DISCORD_TIMEOUT_MS = 10_000;
// '[위여] 이슈 알림' thread, shared with the paid-analysis alerts.
const DEFAULT_THREAD_ID = '1579140348037435492';

const PLAN_NAMES: Readonly<Record<string, string>> = {
    basic: 'Basic',
    standard: 'Standard',
    plus: 'Plus',
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
    kakao: '카카오',
    google: '구글',
    naver: '네이버',
};

interface DiscordConfig {
    botToken: string;
    threadId: string;
}

export interface ResultFeedbackNotice {
    userId: string;
    requestId: string;
    planType: string | null;
    submittedAt: Date;
}

export interface ResultFeedbackUserInfo {
    name: string | null;
    nickname: string | null;
    email: string | null;
    provider: string | null;
}

function configuredDiscord(env: NodeJS.ProcessEnv): DiscordConfig | null {
    if (env.RESULT_FEEDBACK_DISCORD_ENABLED !== 'true') return null;
    const botToken = env.RESULT_FEEDBACK_DISCORD_BOT_TOKEN?.trim();
    const threadId = env.RESULT_FEEDBACK_DISCORD_THREAD_ID?.trim() || DEFAULT_THREAD_ID;
    if (!botToken || !/^\d{5,25}$/.test(threadId)) return null;
    return { botToken, threadId };
}

function text(value: unknown, max = 64): string | null {
    if (typeof value !== 'string') return null;
    // Strip markdown/mention syntax so a profile value cannot format or ping.
    const cleaned = value.replace(/[\u0000-\u001f`*_~|<>@#]/g, '').trim();
    return cleaned ? cleaned.slice(0, max) : null;
}

/** ab***@gmail.com — keeps the first two local characters and the domain. */
export function maskEmail(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const email = value.trim();
    if (email.length > 254 || !/^[^\s@`*_~|<>#]+@[^\s@`*_~|<>#]+$/.test(email)) return null;
    const at = email.lastIndexOf('@');
    if (at <= 0 || at === email.length - 1) return null;
    const local = email.slice(0, at);
    const visible = Array.from(local).slice(0, Math.min(2, Math.max(1, local.length - 1))).join('');
    return `${visible}***@${email.slice(at + 1)}`;
}

export function buildResultFeedbackDiscordPayload(
    notice: ResultFeedbackNotice,
    user: ResultFeedbackUserInfo | null,
) {
    const name = text(user?.name) ?? text(user?.nickname) ?? '이름 없음';
    const provider = user?.provider ? PROVIDER_NAMES[user.provider] ?? '기타' : '-';
    return {
        embeds: [{
            title: '💬 결과 화면에 피드백이 들어왔어요',
            color: 0x5865F2,
            fields: [
                { name: '👤 이름', value: name, inline: true },
                { name: '✉️ 이메일', value: maskEmail(user?.email) ?? '미제공', inline: true },
                { name: '🔑 가입 경로', value: provider, inline: true },
                { name: '🧾 판독', value: `\`${notice.requestId.replace(/[^0-9a-f]/gi, '').slice(0, 8)}\``, inline: true },
                { name: '📦 상품', value: (notice.planType && PLAN_NAMES[notice.planType]) ?? '-', inline: true },
                { name: '📅 작성 시각', value: formatKst(notice.submittedAt), inline: false },
            ],
            footer: { text: '내용은 운영 콘솔 > 결과 피드백에서 확인하세요.' },
        }],
        allowed_mentions: { parse: [] },
    };
}

function operationalFailure(code: string): void {
    // Never log the token, the thread, Discord's response body or user data here.
    console.error('[result-feedback-discord] delivery failed', { code });
}

async function loadUser(userId: string): Promise<ResultFeedbackUserInfo | null> {
    try {
        const { data, error } = await supabaseAdmin
            .from('users')
            .select('name, nickname, email, provider')
            .eq('id', userId)
            .maybeSingle();
        if (error) {
            operationalFailure('USER_LOOKUP_FAILED');
            return null;
        }
        return (data as ResultFeedbackUserInfo | null) ?? null;
    } catch {
        operationalFailure('USER_LOOKUP_FAILED');
        return null;
    }
}

/**
 * Best-effort, at-most-once: a failure is logged and never retried, and it never
 * changes the feedback response. Returns true when Discord accepted the message.
 */
export async function notifyResultFeedbackDiscord(
    notice: ResultFeedbackNotice,
    options: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {},
): Promise<boolean> {
    const config = configuredDiscord(options.env ?? process.env);
    if (!config) return false;

    const user = await loadUser(notice.userId);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCORD_TIMEOUT_MS);
    try {
        const response = await (options.fetcher ?? fetch)(
            `https://discord.com/api/v10/channels/${encodeURIComponent(config.threadId)}/messages`,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bot ${config.botToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify(buildResultFeedbackDiscordPayload(notice, user)),
                signal: controller.signal,
            },
        );
        if (response.ok) return true;
        operationalFailure(response.status === 429 ? 'RATE_LIMITED' : `DISCORD_${response.status}`);
        return false;
    } catch {
        operationalFailure('DISCORD_TIMEOUT_OR_NETWORK');
        return false;
    } finally {
        clearTimeout(timeout);
    }
}
