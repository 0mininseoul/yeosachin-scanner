import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

import { summarizeCherryAccount } from '@/lib/services/cherry/ai-summary';
import type { CherryProfile, CherryProfileResult } from '@/lib/services/cherry/instagram';
import { CherryDeferError } from '@/lib/services/cherry/errors';
import { CherryOpenAiError } from '@/lib/services/cherry/openai';
import { analyzeCherryTarget, CHERRY_ANALYSIS_LABELS, targetFacts } from '@/lib/services/cherry/target-analysis';
import {
    claimVisitorTargetChecks, processTargetCheck, targetLookupPreview, targetView, type CherryLookupPreviewRow, type CherryTargetCheck, type CherryTargetCheckDeps,
} from '@/lib/services/cherry/target-checks';

const NOW = Date.parse('2026-12-02T03:00:00Z');
const DAY = 86_400_000;
const PICTURE = 'https://scontent-ssn1-1.cdninstagram.com/v/t51/maru.jpg';
const ANSWER = {
    headline: '운동과 카페 사진을 자주 올리는 계정이에요',
    personality: '짧고 유쾌한 글과 친구들과 찍은 사진이 많아 **밝고 사교적인 편**으로 보여요.',
    posts: '주로 **헬스장 운동 기록**과 카페 사진을 올려요.',
    recentActivity: '마지막 게시물이 **3일 전**이에요.',
    ratio: '팔로잉이 팔로워의 **94%**예요.',
    notification: '**새로 맞팔한 사람**이 누군지 알려드려요.',
    maleProbability: 82,
};

function profile(overrides: Partial<CherryProfile> = {}): CherryProfile {
    const post = (daysAgo: number, id: string) => ({ id, shortCode: id, caption: '비밀 캡션', imageUrl: null, imageUrls: [], takenAt: new Date(NOW - daysAgo * DAY).toISOString() });
    return {
        id: '9001', username: 'maru.onair_', fullName: '마루', biography: '소개글 비밀', followersCount: 412, followingCount: 388,
        postsCount: 57, isPrivate: false, isVerified: false, profilePicUrl: PICTURE,
        posts: [post(3, 'a'), post(9, 'b'), post(15, 'c'), post(29, 'd'), post(60, 'e')], ...overrides,
    };
}

const completed = (text: string) => Response.json({ status: 'completed', output: [
    { type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text }] },
] });

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    fetchMock = vi.fn<typeof fetch>(async () => completed(JSON.stringify(ANSWER)));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('CHERRY_OPENAI_API_KEY', 'test-key');
    vi.stubEnv('IMAGE_PROXY_SIGNING_SECRET', 's'.repeat(48));
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('pre-analysis facts', () => {
    it('computes the ratio and recent activity in code', () => {
        expect(targetFacts(profile(), NOW)).toEqual({
            followers: 412, following: 388, posts: 57, followingPerFollowerPct: 94,
            lastPostDaysAgo: 3, postsLast30Days: 4, postsSeen: 5,
        });
        expect(targetFacts(profile({ followersCount: 0, posts: [] }), NOW))
            .toMatchObject({ followingPerFollowerPct: null, lastPostDaysAgo: null, postsLast30Days: 0, postsSeen: 0 });
    });
});

describe('pre-analysis with OpenAI', () => {
    it('asks the low-cost model for strict JSON without storing it, and labels the five points', async () => {
        const analysis = await analyzeCherryTarget(profile());
        expect(analysis).toEqual({
            headline: ANSWER.headline,
            points: [
                { label: CHERRY_ANALYSIS_LABELS[0], body: ANSWER.personality },
                { label: CHERRY_ANALYSIS_LABELS[1], body: ANSWER.posts },
                { label: CHERRY_ANALYSIS_LABELS[2], body: ANSWER.recentActivity },
                { label: CHERRY_ANALYSIS_LABELS[3], body: ANSWER.ratio },
                { label: CHERRY_ANALYSIS_LABELS[4], body: ANSWER.notification },
            ],
            maleProbability: 82,
        });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.openai.com/v1/responses');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key');
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({
            model: 'gpt-6-luna', store: false, reasoning: { effort: 'none' }, max_output_tokens: 1_000,
            text: { format: { type: 'json_schema', strict: true } },
        });
        // The numbers, the biography and the captions go out; the name and the handle do not.
        const sent = JSON.stringify(body);
        for (const fact of ['94', '소개글 비밀', '비밀 캡션']) expect(sent).toContain(fact);
        for (const secret of ['마루', 'maru.onair_']) expect(sent).not.toContain(secret);
        expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it('attaches the photos that load in time at low detail, in post order, and marks which posts they belong to', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const url = (id: string) => `https://scontent-ssn1-1.cdninstagram.com/v/t51/${id}.jpg`;
            const base = profile();
            const posts = base.posts.map((post, index) => ({ ...post, imageUrl: index === 3 ? null : url(post.id) }));
            const loadImage = vi.fn(async (link: string) => {
                if (link === url('b')) throw new Error('blocked');
                // A photo still loading when the wait ends is left out.
                if (link === url('c')) return new Promise<string>(() => undefined);
                return `jpeg-${link.slice(-5, -4)}`;
            });
            const pending = analyzeCherryTarget({ ...base, posts }, { loadImage });
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await pending).not.toBeNull();
            // Four post photos and the profile photo, which goes last.
            expect(loadImage).toHaveBeenCalledTimes(5);
            const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
            const content = body.input[0].content as { type: string; text?: string; image_url?: string; detail?: string }[];
            expect(content.filter(part => part.type === 'input_image')).toEqual([
                { type: 'input_image', image_url: 'data:image/jpeg;base64,jpeg-a', detail: 'low' },
                { type: 'input_image', image_url: 'data:image/jpeg;base64,jpeg-e', detail: 'low' },
                { type: 'input_image', image_url: 'data:image/jpeg;base64,jpeg-u', detail: 'low' },
            ]);
            const facts = JSON.parse(content[0].text!.replace(/^사실: /, ''));
            expect(facts.latestPosts.map((post: { photo: boolean }) => post.photo)).toEqual([true, false, false, false, true]);
            expect(facts.latestPosts[0]).toEqual({ daysAgo: 3, caption: '비밀 캡션', photo: true });
            expect(facts.profilePhoto).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('skips the photos close to the deadline but still analyses the captions', async () => {
        const loadImage = vi.fn(async () => 'jpeg');
        const posts = profile().posts.map(post => ({ ...post, imageUrl: 'https://scontent-ssn1-1.cdninstagram.com/v/t51/p.jpg' }));
        expect(await analyzeCherryTarget({ ...profile(), posts }, { loadImage, deadlineAtMs: NOW + 8_000 })).not.toBeNull();
        expect(loadImage).not.toHaveBeenCalled();
        expect(JSON.stringify(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)))).toContain('비밀 캡션');
    });

    it('makes no call without a key', async () => {
        vi.stubEnv('CHERRY_OPENAI_API_KEY', '');
        expect(await analyzeCherryTarget(profile())).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        ['an HTTP error', async () => new Response('busy', { status: 503 })],
        ['an unfinished answer', async () => Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] })],
        ['a refusal', async () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] })],
        ['a missing field', async () => completed(JSON.stringify({ ...ANSWER, ratio: undefined }))],
        ['an empty field', async () => completed(JSON.stringify({ ...ANSWER, headline: '  ' }))],
        ['text that is not JSON', async () => completed('계정 분석')],
        ['a timeout', async () => { throw new DOMException('timed out', 'TimeoutError'); }],
    ])('ends with no analysis on %s', async (_case, reply) => {
        fetchMock.mockImplementation(reply as typeof fetch);
        expect(await analyzeCherryTarget(profile())).toBeNull();
    });

    it('logs only the failure code and status, never the key or the answer', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        fetchMock.mockResolvedValue(new Response('quota body', { status: 429 }));
        await analyzeCherryTarget(profile());
        fetchMock.mockImplementation(async () => { throw new DOMException('timed out', 'TimeoutError'); });
        await analyzeCherryTarget(profile());
        expect(warn.mock.calls).toEqual([
            ['[cherry] target analysis failed', { code: 'http', status: 429 }],
            ['[cherry] target analysis failed', { code: 'timeout' }],
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/test-key|quota body/);
    });

    it('releases the answer of a failed call', async () => {
        const failed = new Response('busy', { status: 503 });
        const cancel = vi.spyOn(failed.body!, 'cancel');
        fetchMock.mockResolvedValue(failed);
        expect(await analyzeCherryTarget(profile())).toBeNull();
        expect(cancel).toHaveBeenCalled();
    });

    it('does not start when too little time is left before the deadline', async () => {
        expect(await analyzeCherryTarget(profile(), { deadlineAtMs: NOW + 2_000 })).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('keeps emphasis marks out of the headline', async () => {
        fetchMock.mockResolvedValue(completed(JSON.stringify({ ...ANSWER, headline: '요즘도 **자주** 쓰는 계정이에요' })));
        expect((await analyzeCherryTarget(profile()))?.headline).toBe('요즘도 자주 쓰는 계정이에요');
    });

    it('trims long text and drops unbalanced emphasis', async () => {
        fetchMock.mockResolvedValue(completed(JSON.stringify({ ...ANSWER, headline: '가'.repeat(90), ratio: '**94%예요\n다음 줄' })));
        const analysis = await analyzeCherryTarget(profile());
        expect(analysis?.headline).toHaveLength(60);
        expect(analysis?.points[3].body).toBe('94%예요 다음 줄');
    });
});

describe('target lookup view', () => {
    const row = (overrides: Partial<CherryTargetCheck>): CherryTargetCheck => ({
        id: '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', username: 'maru.onair_', status: 'done', result_code: 'ok',
        instagram_id: '9001', full_name: '마루', followers_count: 412, following_count: 388, posts_count: 57,
        profile_pic_url: PICTURE, attempts: 1, user_id: null, expires_at: new Date(NOW + DAY).toISOString(), analysis: null,
        male_probability: null, gender_answer: null, ...overrides,
    });

    it('asks "남친이 맞나요?" only of a registrable account the AI rated under 50% a man, until the visitor says yes', () => {
        expect(targetView(row({ male_probability: 30 })).askGender).toBe(true);
        expect(targetView(row({ male_probability: 30, gender_answer: 'rejected' })).askGender).toBe(true);
        expect(targetView(row({ male_probability: 30, gender_answer: 'confirmed' })).askGender).toBe(false);
        expect(targetView(row({ male_probability: 50 })).askGender).toBe(false);
        expect(targetView(row({ male_probability: null })).askGender).toBe(false);
        expect(targetView(row({ male_probability: 30, result_code: 'too_large' })).askGender).toBe(false);
        expect(targetView(row({ male_probability: 30, status: 'running' })).askGender).toBe(false);
    });

    it('shows a private account with its photo, name and counts but no analysis', () => {
        const view = targetView(row({ result_code: 'private', analysis: { headline: 'x', points: [] } }));
        expect(view).toMatchObject({ result: 'private', isPrivate: true, fullName: '마루', followersCount: 412, followingCount: 388, postsCount: 57, analysis: null });
        expect(view.imagePath).toMatch(/^\//);
    });

    it.each([
        ['no points', { headline: 'x' }],
        ['points that are not a list', { headline: 'x', points: 'nope' }],
        ['a point without text', { headline: 'x', points: [{ label: '최근 활동' }] }],
    ])('drops a stored analysis with %s instead of breaking the screen', (_case, analysis) => {
        expect(targetView(row({ analysis: analysis as never })).analysis).toBeNull();
    });

    it('passes a public analysis through and hides details of an account that was not found', () => {
        const analysis = { headline: ANSWER.headline, points: [{ label: '최근 활동', body: 'b' }] };
        expect(targetView(row({ analysis }))).toMatchObject({ isPrivate: false, analysis });
        expect(targetView(row({ result_code: 'not_found', followers_count: null }))).toMatchObject({
            isPrivate: false, followersCount: null, imagePath: null, fullName: null, analysis: null,
        });
    });
});

describe('console copy of a lookup\'s screen', () => {
    const analysis = { headline: ANSWER.headline, points: [{ label: '최근 활동', body: 'b' }] };
    const stored = (overrides: Partial<CherryLookupPreviewRow>): CherryLookupPreviewRow => ({
        id: '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', username: 'maru.onair_', status: 'done', result_code: 'ok',
        full_name: '마루', followers_count: 412, following_count: 388, posts_count: 57, profile_pic_url: PICTURE, analysis,
        user_id: null, created_at: new Date(NOW - 2 * DAY).toISOString(), entry_source: null, entry_detail: null, entry_tags: null,
        ...overrides,
    });

    it('draws a lookup long past the visitor\'s 30 minutes, with what the start page was given and nothing about the visitor', () => {
        const preview = targetLookupPreview(stored({ user_id: '11111111-1111-4111-8111-111111111111' }));
        expect(Object.keys(preview).sort()).toEqual(['arm', 'mediaRemoved', 'signedIn', 'target']);
        expect(preview).toMatchObject({ signedIn: true, arm: null, mediaRemoved: false });
        expect(preview.target).toMatchObject({ status: 'done', result: 'ok', fullName: '마루', followersCount: 412, analysis });
        expect(preview.target.imagePath).toMatch(/^\/api\/image-proxy\?/);
        expect(JSON.stringify(preview)).not.toMatch(/ip_hash|email|11111111/);
    });

    it.each([
        ['ok', true], ['private', true], ['too_large', true],
        ['not_found', false], ['too_small', false], ['verified', false], ['blocked', false], ['unavailable', false],
    ] as const)('shows the profile of a %s lookup only when the visitor saw it', (result, shown) => {
        const { target } = targetLookupPreview(stored({ result_code: result }));
        expect(target.result).toBe(result);
        expect(target.isPrivate).toBe(result === 'private');
        expect(target.fullName !== null && target.followersCount !== null && target.imagePath !== null).toBe(shown);
        expect(target.analysis !== null).toBe(result === 'ok');
    });

    it('reads a lookup that ran out of attempts as "could not check" and one still running as pending', () => {
        expect(targetLookupPreview(stored({ status: 'failed', result_code: null })).target).toMatchObject({ status: 'done', result: 'unavailable', fullName: null });
        expect(targetLookupPreview(stored({ status: 'running', result_code: null })).target).toMatchObject({ status: 'pending', result: null });
    });

    it('says the week-old clean-up took the photo and AI summary, but not for a fresh lookup that simply had none', () => {
        const cleaned = targetLookupPreview(stored({ created_at: new Date(NOW - 8 * DAY).toISOString(), profile_pic_url: null, analysis: null }));
        expect(cleaned).toMatchObject({ mediaRemoved: true, target: { imagePath: null, analysis: null, fullName: '마루', followersCount: 412 } });
        expect(targetLookupPreview(stored({ profile_pic_url: null, analysis: null })).mediaRemoved).toBe(false);
        expect(targetLookupPreview(stored({ created_at: new Date(NOW - 8 * DAY).toISOString() })).mediaRemoved).toBe(false);
        const notFound = stored({ result_code: 'not_found', created_at: new Date(NOW - 8 * DAY).toISOString(), profile_pic_url: null, analysis: null });
        expect(targetLookupPreview(notFound).mediaRemoved).toBe(false);
    });

    it('takes the wording from the ad arm the visit recorded, else leaves it to the default', () => {
        expect(targetLookupPreview(stored({ entry_source: 'meta_ad', entry_detail: 'crush:c1_crush_v2', entry_tags: { utm_source: 'meta', v: 'crush' } })).arm).toBe('crush');
        expect(targetLookupPreview(stored({ entry_source: 'meta_ad', entry_detail: 'ex', entry_tags: null })).arm).toBe('ex');
        expect(targetLookupPreview(stored({ entry_source: 'meta_ad', entry_detail: 'c1_crush_v2', entry_tags: { utm_source: 'meta' } })).arm).toBeNull();
        expect(targetLookupPreview(stored({ entry_source: 'threads', entry_detail: 'crush', entry_tags: { v: 'nope' } })).arm).toBeNull();
    });
});

describe('processing a lookup', () => {
    function run(result: CherryProfileResult, settings: Partial<{ ai_enabled: boolean; max_relationships: number }> = {}, deadlineAtMs = NOW + 60_000) {
        const finish = vi.fn<CherryTargetCheckDeps['finish']>(async () => undefined);
        const deps: Partial<CherryTargetCheckDeps> = {
            claim: async id => ({ id, username: 'maru.onair_', attempts: 1, lease_token: 'lease' }) as never,
            finish,
            collectProfile: async () => result,
            loadSettings: async () => ({ max_relationships: 1500, ai_enabled: true, ...settings }),
            isBlocked: async () => false,
        };
        return processTargetCheck('0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', deadlineAtMs, deps).then(outcome => ({ outcome, patch: finish.mock.calls[0]?.[1] }));
    }

    it('finishes a public account without analysis when OpenAI fails', async () => {
        fetchMock.mockResolvedValue(new Response('busy', { status: 503 }));
        const { outcome, patch } = await run({ status: 'found', profile: profile() });
        expect(outcome).toBe('done');
        expect(patch).toMatchObject({ status: 'done', result_code: 'ok', analysis: null, followers_count: 412 });
    });

    it('finishes without calling OpenAI when there is no key', async () => {
        vi.stubEnv('CHERRY_OPENAI_API_KEY', '');
        const { patch } = await run({ status: 'found', profile: profile() });
        expect(patch).toMatchObject({ status: 'done', result_code: 'ok', analysis: null });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('stores the analysis of a public account, with the rating of a man beside it', async () => {
        const { patch } = await run({ status: 'found', profile: profile() });
        expect(patch?.analysis).toMatchObject({ headline: ANSWER.headline });
        expect(patch?.analysis).not.toHaveProperty('maleProbability');
        expect(patch?.male_probability).toBe(82);
    });

    it('rounds and clamps the rating, and stores none when the AI failed', async () => {
        fetchMock.mockResolvedValue(completed(JSON.stringify({ ...ANSWER, maleProbability: 130.4 })));
        expect((await run({ status: 'found', profile: profile() })).patch?.male_probability).toBe(100);
        fetchMock.mockResolvedValue(new Response('busy', { status: 503 }));
        expect((await run({ status: 'found', profile: profile() })).patch?.male_probability).toBeNull();
    });

    it('keeps a private profile without analysing it', async () => {
        const { patch } = await run({ status: 'found', profile: profile({ isPrivate: true, posts: [] }) });
        expect(patch).toMatchObject({
            result_code: 'private', analysis: null, full_name: '마루', followers_count: 412, posts_count: 57, profile_pic_url: PICTURE,
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('finishes within the lookup deadline, skipping the AI when the collection used it up', async () => {
        const { patch } = await run({ status: 'found', profile: profile() }, {}, NOW + 1_000);
        expect(patch).toMatchObject({ result_code: 'ok', analysis: null, followers_count: 412 });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('skips the AI when Cherry AI is switched off', async () => {
        const { patch } = await run({ status: 'found', profile: profile() }, { ai_enabled: false });
        expect(patch).toMatchObject({ result_code: 'ok', analysis: null });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('judges followers and following together against the limit and records that limit with the counts', async () => {
        const judged = (followersCount: number, followingCount: number, extra: Partial<CherryProfile> = {}) => run(
            { status: 'found', profile: profile({ followersCount, followingCount, ...extra }) }, { ai_enabled: false, max_relationships: 2000 },
        ).then(({ patch }) => patch);
        expect(await judged(1700, 300)).toMatchObject({ result_code: 'ok', followers_count: 1700, following_count: 300, relationship_limit: 2000 });
        expect(await judged(1700, 301)).toMatchObject({ result_code: 'too_large', followers_count: 1700, relationship_limit: 2000 });
        expect(await judged(1700, 301, { isPrivate: true })).toMatchObject({ result_code: 'private', relationship_limit: 2000 });
        const missing = (await run({ status: 'not_found' })).patch;
        expect(missing).toMatchObject({ result_code: 'not_found' });
        expect(missing).not.toHaveProperty('relationship_limit');
    });
});

describe('report summary with OpenAI', () => {
    const input = {
        eventId: 'e1', username: 'seoa.ondo_', fullName: '박서아', biography: '그림 그려요 she/her',
        captions: ['전시 다녀옴'], images: ['AAAA', 'BBBB'], attempt: 1,
    };
    const summary = {
        headline: '전시와 그림을 좋아하는 계정이에요', description: '전시 후기를 자주 올려요.', interest: '확인 어려움',
        posts: '전시 후기', tags: ['#전시', '그림', '카페', '산책', '사진', '여행', '일곱'], statedGender: 'female', genderEvidence: 'she/her',
    };

    it('sends the photos at low detail and keeps the summary shape', async () => {
        fetchMock.mockResolvedValue(completed(JSON.stringify(summary)));
        const result = await summarizeCherryAccount(input);
        expect(result).toEqual({
            headline: summary.headline, description: summary.description, interest: null, posts: '전시 후기',
            tags: ['전시', '그림', '카페', '산책', '사진'], gender: 'female',
        });
        const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
        expect(body).toMatchObject({ model: 'gpt-6-luna', store: false, text: { format: { type: 'json_schema', strict: true } } });
        const images = body.input[0].content.filter((part: { type: string }) => part.type === 'input_image');
        expect(images).toEqual([
            { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA', detail: 'low' },
            { type: 'input_image', image_url: 'data:image/jpeg;base64,BBBB', detail: 'low' },
        ]);
    });

    it('drops a gender the profile text does not state', async () => {
        fetchMock.mockResolvedValue(completed(JSON.stringify({ ...summary, genderEvidence: '여자' })));
        expect((await summarizeCherryAccount(input)).gender).toBe('unknown');
    });

    it('fails without a key so the report marks the summary failed', async () => {
        vi.stubEnv('CHERRY_OPENAI_API_KEY', '');
        await expect(summarizeCherryAccount(input)).rejects.toBeInstanceOf(CherryOpenAiError);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('signing in after a signed-out lookup', () => {
    const BROWSER = '7f0c2f4e-1b2a-4c3d-8e9f-0a1b2c3d4e5f';
    const CHECK = '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b';
    function recorder(error: unknown = null) {
        const updates: Array<{ patch: unknown; filters: string[] }> = [];
        const db = {
            from: (table: string) => ({
                update: (patch: unknown) => {
                    const entry = { patch, filters: [`table:${table}`] };
                    updates.push(entry);
                    const chain = {
                        is: (column: string, value: unknown) => { entry.filters.push(`${column} is ${value}`); return chain; },
                        eq: (column: string, value: unknown) => { entry.filters.push(`${column} = ${value}`); return chain; },
                        or: (filter: string) => { entry.filters.push(`or ${filter}`); return chain; },
                        then: (resolve: (value: { error: unknown }) => void) => resolve({ error }),
                    };
                    return chain;
                },
            }),
        };
        return { db: db as never, updates };
    }

    it('gives the member every signed-out lookup from this browser and the one the sign-in came back to', async () => {
        const { db, updates } = recorder();
        await claimVisitorTargetChecks('member-1', { browserId: BROWSER, checkId: CHECK }, db);
        expect(updates).toEqual([
            { patch: { user_id: 'member-1' }, filters: ['table:cherry_target_checks', 'user_id is null', `browser_id = ${BROWSER}`] },
            { patch: { user_id: 'member-1' }, filters: ['table:cherry_target_checks', 'user_id is null', `id = ${CHECK}`, `or browser_id.is.null,browser_id.eq.${BROWSER}`] },
        ]);
    });

    it('takes a lookup from another browser only when it predates browsers, and never fails the page', async () => {
        const { db, updates } = recorder();
        await claimVisitorTargetChecks('member-1', { browserId: null, checkId: CHECK }, db);
        expect(updates).toEqual([
            { patch: { user_id: 'member-1' }, filters: ['table:cherry_target_checks', 'user_id is null', `id = ${CHECK}`, 'browser_id is null'] },
        ]);
        const nothing = recorder();
        await claimVisitorTargetChecks('member-1', { browserId: null, checkId: null }, nothing.db);
        expect(nothing.updates).toEqual([]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await expect(claimVisitorTargetChecks('member-1', { browserId: BROWSER, checkId: null }, recorder({ code: '42501' }).db)).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith('[cherry] visitor lookups not claimed');
        warn.mockRestore();
    });
});

describe('a lookup the read could not finish', () => {
    const ID = '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b';
    async function defer(error: unknown, claimed: { attempts: number; created_at?: string }) {
        const finish = vi.fn<CherryTargetCheckDeps['finish']>(async () => undefined);
        const outcome = await processTargetCheck(ID, Date.now() + 60_000, {
            claim: async id => ({ id, username: 'maru.onair_', lease_token: 'lease', ...claimed }) as never,
            finish,
            collectProfile: async () => { throw error; },
        });
        return { outcome, patch: finish.mock.calls[0]?.[1] };
    }

    it('waits again without spending the try when no account had room or the run is still going', async () => {
        const result = await defer(new CherryDeferError('provider_capacity', { delaySeconds: 60, countAttempt: false }), { attempts: 4 });
        expect(result).toEqual({ outcome: 'deferred', patch: { status: 'queued', attempts: 3 } });
    });

    it('spends the try on its own failure and ends as unavailable after the last one', async () => {
        expect(await defer(new CherryDeferError('provider_start_failed', { delaySeconds: 300 }), { attempts: 2 }))
            .toEqual({ outcome: 'deferred', patch: { status: 'queued' } });
        expect((await defer(new CherryDeferError('provider_start_failed', { delaySeconds: 300 }), { attempts: 4 })).patch)
            .toMatchObject({ status: 'done', result_code: 'unavailable' });
    });

    it('ends as unavailable once it is 30 minutes old, whatever the wait', async () => {
        const old = new Date(Date.now() - 31 * 60_000).toISOString();
        const result = await defer(new CherryDeferError('provider_capacity', { delaySeconds: 60, countAttempt: false }), { attempts: 1, created_at: old });
        expect(result.outcome).toBe('done');
        expect(result.patch).toMatchObject({ status: 'done', result_code: 'unavailable' });
        const fresh = new Date(Date.now() - 29 * 60_000).toISOString();
        expect((await defer(new CherryDeferError('provider_capacity', { delaySeconds: 60, countAttempt: false }), { attempts: 1, created_at: fresh })).outcome)
            .toBe('deferred');
    });
});
