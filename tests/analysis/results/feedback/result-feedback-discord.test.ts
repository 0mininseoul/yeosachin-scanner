import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const maybeSingle = vi.fn();
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: {
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }),
    },
}));

import {
    buildResultFeedbackDiscordPayload,
    maskEmail,
    notifyResultFeedbackDiscord,
} from '@/lib/services/feedback/discord';

const notice = {
    userId: '123e4567-e89b-42d3-a456-426614174000',
    requestId: '223e4567-e89b-42d3-a456-426614174000',
    planType: 'standard',
    submittedAt: new Date('2026-12-07T12:00:00Z'),
};

describe('result feedback Discord notice', () => {
    it('masks the email and shows the name, plan and reading reference', () => {
        expect(maskEmail('abcdef@gmail.com')).toBe('ab***@gmail.com');
        expect(maskEmail('a@x.com')).toBe('a***@x.com');
        expect(maskEmail('not-an-email')).toBeNull();

        const payload = buildResultFeedbackDiscordPayload(notice, {
            name: '박영민', nickname: null, email: 'abcdef@gmail.com', provider: 'kakao',
        });
        const values = Object.fromEntries(payload.embeds[0].fields.map(f => [f.name, f.value]));
        expect(values['👤 이름']).toBe('박영민');
        expect(values['✉️ 이메일']).toBe('ab***@gmail.com');
        expect(values['🔑 가입 경로']).toBe('카카오');
        expect(values['🧾 판독']).toBe('`223e4567`');
        expect(values['📦 상품']).toBe('Standard');
        expect(values['📅 작성 시각']).toBe('2026-12-07 21:00 (KST)');
        expect(payload.allowed_mentions).toEqual({ parse: [] });
    });

    it('sends nothing unless enabled, and never includes the feedback body', async () => {
        const fetcher = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
        expect(await notifyResultFeedbackDiscord(notice, { env: {} as NodeJS.ProcessEnv, fetcher })).toBe(false);
        expect(fetcher).not.toHaveBeenCalled();

        maybeSingle.mockResolvedValue({
            data: { name: null, nickname: '@everyone', email: null, provider: 'google' },
            error: null,
        });
        const env = { RESULT_FEEDBACK_DISCORD_ENABLED: 'true', RESULT_FEEDBACK_DISCORD_BOT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
        expect(await notifyResultFeedbackDiscord(notice, { env, fetcher })).toBe(true);
        const [url, init] = fetcher.mock.calls[0];
        expect(url).toBe('https://discord.com/api/v10/channels/1579140348037435492/messages');
        const sent = JSON.parse(init.body);
        expect(Object.keys(sent)).toEqual(['embeds', 'allowed_mentions']);
        expect(sent.embeds[0].fields[0].value).toBe('everyone');
    });
});
