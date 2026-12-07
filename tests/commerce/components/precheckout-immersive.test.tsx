// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PRECHECKOUT_BLITE_SCHEMA_VERSION,
} from '@/lib/services/precheckout/blite-contract';

const analyticsMocks = vi.hoisted(() => ({
    PRECHECKOUT_EVENTS: {
        BLITE_AVAILABLE: 'precheckout_blite_available',
        BLITE_RESULT_VIEWED: 'precheckout_blite_result_viewed',
        BLITE_PROFILE_RESULT_VIEWED: 'precheckout_blite_profile_result_viewed',
        BLITE_FALLBACK_SELECTED: 'precheckout_blite_fallback_selected',
        BLITE_FALLBACK_CTA_CLICKED: 'precheckout_blite_fallback_cta_clicked',
        BLITE_GENDER_CONFIRMATION_COMPLETED: 'precheckout_blite_gender_confirmation_completed',
        BLITE_PREVIEW_CTA_CLICKED: 'precheckout_blite_preview_cta_clicked',
        DEMO_STARTED: 'precheckout_demo_started',
        DEMO_COMPLETED: 'precheckout_demo_completed',
        DEMO_FAILED: 'precheckout_demo_failed',
        PLAN_GATE_REACHED: 'precheckout_plan_gate_reached',
    },
    trackPrecheckoutEvent: vi.fn(),
}));

vi.mock('@/lib/services/analytics', () => analyticsMocks);
const recordViewedScreen = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/precheckout/blite-viewed-screen', () => ({ recordBliteViewedScreen: recordViewedScreen }));

import {
    __resetBrowserBliteRequestsForTest,
    PrecheckoutImmersive,
} from '../../../components/precheckout-immersive';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;

const PREFLIGHT_ID = '123e4567-e89b-42d3-a456-426614174000';
const SUBMITTED_AT = '2026-08-15T00:00:00.000Z';

function validDto(overrides: {
    genderRead?: { likelyFemale: boolean; confidence: number; reasons: [string, string, string] };
    candidateRange?: { min: number; max: number };
    postCount?: number;
} = {}) {
    return {
        schemaVersion: PRECHECKOUT_BLITE_SCHEMA_VERSION,
        persona: {
            headline: '관계를 자주 드러내는 활발한 소통형 계정',
            summary: '최근 공개 피드에서 관계와 소통 패턴이 반복적으로 관찰됐어요.',
        },
        signals: [
            { claim: '태그된 사람과의 관계를 자주 드러내는 편이에요.', category: '관계 노출 성향', confidence: 0.82, band: 'high' as const },
            { claim: '캐러셀 게시물을 자주 활용해요.', category: '게시 습관', confidence: 0.62, band: 'medium' as const },
            { claim: '해시태그 사용이 적은 편이에요.', category: '게시 습관', confidence: 0.35, band: 'low' as const },
            { claim: '댓글 반응을 활발히 유도해요.', category: '소통 성향', confidence: 0.71, band: 'high' as const },
        ],
        candidateRange: overrides.candidateRange ?? { min: 3, max: 9 },
        genderRead: overrides.genderRead ?? {
            likelyFemale: false,
            confidence: 0.62,
            reasons: [
                '프로필과 공개 피드 신호가 한쪽으로 뚜렷하지 않아요.',
                '태그된 계정 구성이 한쪽으로 치우치지 않았어요.',
                '게시물 주제가 다양한 편이에요.',
            ],
        },
        postCount: overrides.postCount ?? 8,
        evidenceFields: ['post.caption', 'post.hashtags', 'post.taggedUsers'],
    };
}

function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function completeStatus() {
    return {
        state: 'complete',
        submittedAt: SUBMITTED_AT,
        fallbackAt: new Date(Date.parse(SUBMITTED_AT) + 78_000).toISOString(),
        dto: validDto(),
    };
}

function pendingStatus() {
    return {
        state: 'pending',
        submittedAt: SUBMITTED_AT,
        fallbackAt: new Date(Date.parse(SUBMITTED_AT) + 78_000).toISOString(),
        retryAfterMs: 1_000,
    };
}

function parentPendingStatus() {
    return {
        state: 'parent_pending',
        parentState: 'pending',
        retryAfterMs: 1_000,
    };
}

function unavailableStatus() {
    return { state: 'unavailable' };
}

function expiredStatus() {
    return { state: 'expired' };
}

function terminalStatus() {
    return { state: 'terminal' };
}

function failedStatus() {
    return {
        state: 'failed',
        submittedAt: SUBMITTED_AT,
        fallbackAt: new Date(Date.parse(SUBMITTED_AT) + 78_000).toISOString(),
    };
}

function noBody(status = 204): Response {
    return new Response(null, { status });
}

async function settleUi() {
    await act(async () => {
        for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });
}

async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await settleUi();
}

function clickButton(container: HTMLElement, label: string) {
    const button = [...container.querySelectorAll('button')]
        .find(candidate => candidate.textContent?.trim() === label);
    if (!button) throw new Error(`button not found: ${label}`);
    act(() => button.click());
}

describe('PrecheckoutImmersive', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        __resetBrowserBliteRequestsForTest();
        analyticsMocks.trackPrecheckoutEvent.mockReset();
        recordViewedScreen.mockClear();
        vi.useFakeTimers();
        vi.setSystemTime(new Date(SUBMITTED_AT));
        vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        })));
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        document.body.style.overflow = '';
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('starts the waiting demo immediately for an unresolved B-lite status', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-target-card]')).toBeNull();
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
        expect(container.textContent).not.toContain('상세 분석 보기');
    });

    it('does not let a durable result preempt the initial four-stage pass', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(completeStatus())));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
    });

    it('reads a ready result as soon as the four graphs end', async () => {
        const demoEnd = Date.parse(SUBMITTED_AT) + 20_000;
        const fetchMock = vi.fn(async () => Date.now() < demoEnd
            ? jsonResponse({ ...pendingStatus(), retryAfterMs: 1_700 }, 202)
            : jsonResponse(completeStatus()));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT) - 3_000,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(19_999);
        const readsDuringDemo = fetchMock.mock.calls.length;
        expect(container.querySelector('[data-precheckout-result]')).toBeNull();

        await advance(1);
        expect(fetchMock).toHaveBeenCalledTimes(readsDuringDemo + 1);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(recordViewedScreen).toHaveBeenCalledExactlyOnceWith(PREFLIGHT_ID, null, 'result', false, expect.any(String));
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_result_viewed', PREFLIGHT_ID, { duration_ms: 23_000, after_graph_ms: 0 },
        );
    });

    it.each(['load', 'error'])('records a profile image only after a visible result image emits %s', async (event) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(completeStatus())));
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                targetProfileImage: 'https://example.com/photo.jpg',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(recordViewedScreen).toHaveBeenCalledExactlyOnceWith(PREFLIGHT_ID, null, 'result', false, expect.any(String));
        const image = container.querySelector('[data-precheckout-result] img');
        expect(image).not.toBeNull();
        await act(async () => { image?.dispatchEvent(new Event(event)); });
        if (event === 'load') {
            expect(recordViewedScreen).toHaveBeenCalledTimes(2);
            expect(recordViewedScreen).toHaveBeenLastCalledWith(PREFLIGHT_ID, null, 'result', true, recordViewedScreen.mock.calls[0][4]);
        } else {
            expect(recordViewedScreen).toHaveBeenCalledTimes(1);
        }
    });

    it('keeps an earlier status read scheduled after the immediate graph-end read', async () => {
        const readyAt = Date.parse(SUBMITTED_AT) + 20_100;
        vi.stubGlobal('fetch', vi.fn(async () => Date.now() < readyAt
            ? jsonResponse({ ...pendingStatus(), retryAfterMs: 1_700 }, 202)
            : jsonResponse(completeStatus())));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);
        expect(container.querySelector('[data-precheckout-delayed-state="pending"]')).not.toBeNull();

        await advance(400);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
    });

    it('keeps the server advised poll interval while the preview is close to the end of the graphs', async () => {
        const readyAt = Date.parse(SUBMITTED_AT) + 21_001;
        const fetchMock = vi.fn(async () => Date.now() < readyAt
            ? jsonResponse(pendingStatus(), 202)
            : jsonResponse(completeStatus()));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(19_000);
        const readsDuringDemo = fetchMock.mock.calls.length;
        await advance(1_000);
        expect(container.querySelector('[data-precheckout-delayed-state="pending"]')).not.toBeNull();

        await advance(999);
        expect(fetchMock).toHaveBeenCalledTimes(readsDuringDemo + 1);
        await advance(1_001);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_result_viewed', PREFLIGHT_ID, { after_graph_ms: 2_000 },
        );
    });

    it('backs off once the short preview reveal window has passed', async () => {
        const fetchMock = vi.fn(async () => jsonResponse(pendingStatus(), 202));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);
        await advance(30_000);
        const readsAtCutoff = fetchMock.mock.calls.length;

        await advance(4_999);
        expect(fetchMock).toHaveBeenCalledTimes(readsAtCutoff);
        await advance(1);
        expect(fetchMock).toHaveBeenCalledTimes(readsAtCutoff + 1);
    });

    it('rechecks immediately on foreground resume with a single status read', async () => {
        let ready = false;
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const fetchMock = vi.fn(async () => ready
            ? jsonResponse(completeStatus())
            : jsonResponse(parentPendingStatus(), 202));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);
        hidden.mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        const readsWhileHidden = fetchMock.mock.calls.length;
        ready = true;
        await advance(120_000);
        expect(fetchMock).toHaveBeenCalledTimes(readsWhileHidden);

        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('pageshow'));
        await advance(1);

        expect(fetchMock).toHaveBeenCalledTimes(readsWhileHidden + 1);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
    });

    it('reveals an already cached result on resume when the graph timer was suspended', async () => {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const fetchMock = vi.fn(async () => jsonResponse(completeStatus()));
        vi.stubGlobal('fetch', fetchMock);
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        hidden.mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        vi.setSystemTime(new Date(Date.parse(SUBMITTED_AT) + 120_000));

        hidden.mockReturnValue(false);
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));

        expect(fetchMock).toHaveBeenCalledOnce();
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(recordViewedScreen).toHaveBeenCalledExactlyOnceWith(PREFLIGHT_ID, null, 'result', false, expect.any(String));
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_result_viewed', PREFLIGHT_ID, { after_graph_ms: 100_000 },
        );
    });

    it('queues the graph-end refresh behind an in-flight parent read', async () => {
        let resolveRead!: (response: Response) => void;
        const slowRead = new Promise<Response>(resolve => { resolveRead = resolve; });
        const fetchMock = vi.fn(async () => {
            const ms = Date.now() - Date.parse(SUBMITTED_AT);
            if (ms < 19_500) return jsonResponse({ ...parentPendingStatus(), retryAfterMs: 1_500 }, 202);
            if (ms < 20_050) return slowRead;
            return jsonResponse(completeStatus());
        });
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(19_500);
        const callsAtGraphEnd = fetchMock.mock.calls.length;
        await advance(550);
        expect(fetchMock).toHaveBeenCalledTimes(callsAtGraphEnd);

        await act(async () => resolveRead(jsonResponse(parentPendingStatus(), 202)));
        await advance(1);
        expect(fetchMock).toHaveBeenCalledTimes(callsAtGraphEnd + 1);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
    });

    it('shows and tracks the verified profile result separately from the full result', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            state: 'profile_result', profile: { followersCount: 1200, followingCount: 300 },
        })));
        const onGoToPlans = vi.fn();
        const onBliteResultShown = vi.fn();
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                onBliteResultShown,
                onGoToPlans,
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.querySelector('[data-precheckout-profile-result]')?.textContent).toContain('1,200');
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(onBliteResultShown).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_profile_result_viewed', PREFLIGHT_ID, { after_graph_ms: 0, empty_feed: false },
        );
        expect(analyticsMocks.trackPrecheckoutEvent).not.toHaveBeenCalledWith(
            'precheckout_blite_result_viewed', PREFLIGHT_ID, expect.anything(),
        );
        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
    });

    it('shows the empty-feed sheet when the recorded post total is 0', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
            state: 'profile_result', profile: { followersCount: 312, followingCount: 287, postsCount: 0 },
        }));
        vi.stubGlobal('fetch', fetchMock);
        const onGoToPlans = vi.fn();
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                targetUsername: 'target_account',
                onGoToPlans,
            }));
        });
        await settleUi();
        await advance(20_000);

        const sent = new Headers(fetchMock.mock.calls[0][1]?.headers);
        expect(sent.get('x-precheckout-blite-profile-result')).toBe('1');
        expect(sent.get('x-precheckout-blite-profile-posts-count')).toBe('1');
        const sheet = container.querySelector('[data-precheckout-empty-feed]');
        expect(sheet?.textContent).toContain('@target_account');
        expect(sheet?.textContent).toContain('게시물 0개 계정도');
        expect(sheet?.textContent).toContain('312 : 287');
        expect(sheet?.textContent).toContain('287명');
        expect(sheet?.textContent).toContain('위험도 1위');
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_profile_result_viewed', PREFLIGHT_ID, { after_graph_ms: 0, empty_feed: true },
        );
        clickButton(container, '누군지 확인하기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
    });

    it('keeps plans closed until the full B-lite result CTA is clicked', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(completeStatus())));
        const onGoToPlans = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_available', PREFLIGHT_ID,
        );
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_demo_completed', PREFLIGHT_ID, { demo_mode: 'result', duration_ms: 20_000, after_graph_ms: 0 },
        );
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).toBeNull();
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(container.textContent).not.toContain('성별 판독 요약');
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_result_viewed', PREFLIGHT_ID, { duration_ms: 20_000, after_graph_ms: 0 },
        );
        expect(container.textContent).toContain('@target');
        expect(container.textContent).toContain('관계를 자주 드러내는 활발한 소통형 계정');
        expect(onGoToPlans).not.toHaveBeenCalled();
        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_plan_gate_reached', PREFLIGHT_ID, { demo_mode: 'result' },
        );
    });

    it('keeps parent pending in a static delayed state indefinitely after one graph pass', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse(parentPendingStatus(), 202));
        vi.stubGlobal('fetch', fetchMock);
        const onGoToPlans = vi.fn();
        const onRetry = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
                onRetry,
            }));
        });
        await settleUi();
        await advance(20_000);
        expect(container.querySelector('[data-precheckout-delayed-state="parent_pending"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-progress]')).toBeNull();

        await advance(90_000);

        expect(container.querySelector('[data-precheckout-delayed-state="parent_pending"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.textContent).not.toContain('다시 확인하기');
        expect(onGoToPlans).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(64);
    });

    it('keeps fail-open transient reads in the static delayed state without elapsed retry', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));
        const onGoToPlans = vi.fn();
        const onRetry = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
                onRetry,
            }));
        });
        await settleUi();
        expect(onGoToPlans).not.toHaveBeenCalled();
        expect(container.textContent).not.toContain('상세 분석 보기');
        await advance(110_000);

        expect(container.querySelector('[data-precheckout-delayed-state="pending"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.textContent).not.toContain('다시 확인하기');
        expect(onGoToPlans).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
    });

    it('opens a plans fallback only for an authoritative ready-parent unavailable state', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(unavailableStatus())));
        const onGoToPlans = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
            }));
        });
        await settleUi();

        await advance(20_000);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(container.textContent).toContain('상세 분석 보기');
        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_fallback_cta_clicked', PREFLIGHT_ID, {
                parent_state: 'ready',
                fallback_reason: 'blite_unavailable',
            },
        );
    });

    it('keeps the plan gate closed through a demo runtime error until the initial pass ends', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));
        vi.stubGlobal('matchMedia', vi.fn(() => {
            throw new Error('media query unavailable');
        }));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(19_999);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        await advance(1);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
    });

    it('keeps a ready-parent terminal B-lite status on the existing plans fallback', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(failedStatus())));
        const onGoToPlans = vi.fn();
        const onRetry = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
                onRetry,
            }));
        });
        await settleUi();
        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        await advance(1);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(container.textContent).toContain('상세 분석 보기');
        expect(container.textContent).not.toContain('B-lite');
        expect(container.textContent).not.toContain('실패');
        expect(onRetry).not.toHaveBeenCalled();

        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
        expect(onRetry).not.toHaveBeenCalled();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_fallback_cta_clicked', PREFLIGHT_ID, {
                parent_state: 'ready',
                fallback_reason: 'blite_terminal',
            },
        );
    });

    it('offers an explicit retry for an authoritative expired parent status', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(expiredStatus(), 410)));
        const onRetry = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
                onRetry,
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.textContent).toContain('다시 확인하기');
        expect(onRetry).not.toHaveBeenCalled();
        clickButton(container, '다시 확인하기');
        expect(onRetry).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_fallback_cta_clicked', PREFLIGHT_ID, {
                parent_state: 'expired',
                fallback_reason: 'preflight_expired',
            },
        );
    });

    it('offers an explicit retry for an authoritative terminal parent status', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(terminalStatus())));
        const onRetry = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
                onRetry,
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.textContent).toContain('다시 확인하기');
        clickButton(container, '다시 확인하기');
        expect(onRetry).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_fallback_cta_clicked', PREFLIGHT_ID, {
                parent_state: 'unknown',
                fallback_reason: 'blite_terminal',
            },
        );
    });

    it('reconstructs a complete result on refresh without a second status request', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse(completeStatus()));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: 'claim-token',
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        act(() => root.unmount());
        root = createRoot(container);
        await act(async () => {
            root.render(createElement(StrictMode, null, createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: 'claim-token',
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            })));
        });
        await settleUi();

        expect(fetchMock).toHaveBeenCalledOnce();
        const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect((options.headers as Record<string, string>)['x-preflight-claim-token'])
            .toBe('claim-token');
    });

    it('always renders a fresh initial pass at mount, even with a stale accepted-preflight timestamp', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 20_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        expect(container.querySelector('[data-precheckout-demo-phase="initial"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-progress]')).toBeNull();
        expect(container.textContent).toContain('1/4');

        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-phase="initial"]')).not.toBeNull();
        await advance(1);
        expect(container.querySelector('[data-precheckout-delayed-state]')).not.toBeNull();
    });

    it('renders a fresh visible entry on every remount instead of resuming a stale elapsed position', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 20_000;
        const props = {
            preflightId: PREFLIGHT_ID,
            claimToken: null,
            submittedAtMs: staleSubmittedAtMs,
            targetUsername: 'target',
            onGoToPlans: vi.fn(),
        };

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, props));
        });
        await settleUi();
        expect(container.querySelector('[data-precheckout-demo-phase="initial"]')).not.toBeNull();

        act(() => root.unmount());
        vi.setSystemTime(new Date(Date.parse(SUBMITTED_AT) + 5_000));
        root = createRoot(container);
        await act(async () => {
            root.render(createElement(StrictMode, null, createElement(PrecheckoutImmersive, props)));
        });
        await settleUi();

        expect(container.querySelector('[data-precheckout-demo-phase="initial"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-demo-phase="waiting"]')).toBeNull();
    });

    it('gives a partially elapsed submission clock the whole initial pass without elapsed retry', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(noBody()));
        // The submission deadline has only 8s left at mount, but a pending parent remains
        // delayed after the fresh initial pass rather than becoming retryable at T+90.
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 82_000;
        const onGoToPlans = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans,
            }));
        });
        await settleUi();

        await advance(8_000);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();

        await advance(11_999);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();

        await advance(24_000);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-delayed-state="pending"]')).not.toBeNull();
        expect(onGoToPlans).not.toHaveBeenCalled();
    });

    it('shows a durable complete result after the initial pass for a stale exclusion-screen entry', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(completeStatus())));
        // Five minutes parked on the exclusion screen: the original T+90 UX deadline is already
        // long past at mount, but the durable DTO is still the truthful thing to show.
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 300_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(19_999);
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        await advance(1);

        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(container.textContent).toContain('@target');
    });

    it('lets an in-flight complete read win at the visible deadline before fallback is latched', async () => {
        let resolveFetch!: (response: Response) => void;
        const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>(resolve => {
            resolveFetch = resolve;
        }));
        vi.stubGlobal('fetch', fetchMock);
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 300_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        expect(fetchMock).toHaveBeenCalledOnce();

        await advance(44_000);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(analyticsMocks.trackPrecheckoutEvent).not.toHaveBeenCalledWith(
            'precheckout_blite_fallback_selected', PREFLIGHT_ID, expect.anything(),
        );

        await act(async () => {
            resolveFetch(jsonResponse(completeStatus()));
        });
        await settleUi();

        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(analyticsMocks.trackPrecheckoutEvent).not.toHaveBeenCalledWith(
            'precheckout_blite_fallback_selected', PREFLIGHT_ID, expect.anything(),
        );
    });

    it('lets the next slow status read reveal a durable complete result before fallback analytics', async () => {
        const completeAtMs = Date.parse(SUBMITTED_AT) + 45_000;
        const fetchMock = vi.fn().mockImplementation(() => (
            Date.now() < completeAtMs
                ? Promise.resolve(noBody())
                : Promise.resolve(jsonResponse(completeStatus()))
        ));
        vi.stubGlobal('fetch', fetchMock);
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 300_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(45_000);
        expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(analyticsMocks.trackPrecheckoutEvent).not.toHaveBeenCalledWith(
            'precheckout_blite_fallback_selected', PREFLIGHT_ID, expect.anything(),
        );
    });

    it('never upgrades a terminal failure when a later read reports complete', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse(failedStatus()))
            .mockResolvedValueOnce(jsonResponse(completeStatus()));
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        await advance(1);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(recordViewedScreen).toHaveBeenCalledExactlyOnceWith(PREFLIGHT_ID, null, 'fallback_plans', false, expect.any(String));
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_fallback_selected', PREFLIGHT_ID,
            { fallback_reason: 'blite_terminal' },
        );
    });

    it('keeps a stale unresolved entry delayed indefinitely without a client deadline fallback', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pendingStatus(), 202));
        vi.stubGlobal('fetch', fetchMock);
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 300_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(20_000);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-delayed-state]')).not.toBeNull();

        await advance(24_000);
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        expect(container.querySelector('[data-precheckout-delayed-state="pending"]')).not.toBeNull();
        expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    });

    it('falls back at the first graph boundary for a stale terminal failure, without the extra loop', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(failedStatus())));
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 300_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        await advance(1);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(container.textContent).not.toContain('실패');
    });

    it('does not hold a terminal failure through the loop granted to a partially elapsed clock', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(failedStatus())));
        // Only 8s of the submission clock is left, so this mount is granted the extra visible
        // loop; a terminal failure has nothing to spend it on.
        const staleSubmittedAtMs = Date.parse(SUBMITTED_AT) - 82_000;

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: staleSubmittedAtMs,
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();

        await advance(19_999);
        expect(container.querySelector('[data-precheckout-demo-mode="waiting"]')).not.toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).toBeNull();
        await advance(1);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
    });

    it('gates a high-confidence female read behind a confirmation screen before revealing the result', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({
                genderRead: { likelyFemale: true, confidence: 0.70, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
            }),
        })));
        const onGoToPlans = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.textContent).toContain('여성일 가능성이 높다는 고신뢰 판독');
        expect(container.textContent).toContain('근거 하나');
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
        expect(container.textContent).not.toContain('상세 분석 보기');

        clickButton(container, '예');
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_gender_confirmation_completed', PREFLIGHT_ID,
            { gender_confirmation_outcome: 'confirmed' },
        );
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(container.textContent).not.toContain('성별 판독 요약');
        expect(onGoToPlans).not.toHaveBeenCalled();
        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
    });

    it('keeps keyboard focus on the direction choice when the mobile fullscreen graph ends', async () => {
        vi.stubGlobal('matchMedia', vi.fn((media: string) => ({
            matches: media.includes('max-width'),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        })));
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({
                genderRead: { likelyFemale: true, confidence: 0.9, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
            }),
        })));
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID, claimToken: null, onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent?.trim() === '예');
        expect(button).toBeDefined();
        button!.focus();
        expect(document.body.style.overflow).toBe('hidden');

        await advance(20_000);
        expect(document.activeElement).toBe(button);
        expect(container.textContent).toContain('근거 하나');
        expect(document.body.style.overflow).toBe('');
    });

    it('accepts the direction confirmation during the graphs and reveals the full result at the end', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({
                genderRead: { likelyFemale: true, confidence: 0.9, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
            }),
        })));
        const onGoToPlans = vi.fn();
        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID, claimToken: null, onGoToPlans,
            }));
        });
        await settleUi();
        const demo = container.querySelector<HTMLElement>('[data-precheckout-demo-mode="waiting"]');
        expect(demo).not.toBeNull();
        clickButton(demo!, '예');
        expect(container.querySelector('[data-precheckout-result]')).toBeNull();
        await advance(20_000);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(onGoToPlans).not.toHaveBeenCalled();
    });

    it('suppresses the result and reports no fallback when a high-confidence gender read is rejected', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({
                genderRead: { likelyFemale: true, confidence: 0.95, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
            }),
        })));
        const onGoToPlans = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans,
            }));
        });
        await settleUi();
        await advance(20_000);

        clickButton(container, '아니오');
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_blite_gender_confirmation_completed', PREFLIGHT_ID,
            { gender_confirmation_outcome: 'rejected' },
        );
        expect(analyticsMocks.trackPrecheckoutEvent).not.toHaveBeenCalledWith(
            'precheckout_blite_fallback_selected', PREFLIGHT_ID, expect.anything(),
        );
        expect(container.querySelector('[data-precheckout-result-card]')).toBeNull();
        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(onGoToPlans).not.toHaveBeenCalled();

        clickButton(container, '상세 분석 보기');
        expect(onGoToPlans).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent).toHaveBeenCalledWith(
            'precheckout_plan_gate_reached', PREFLIGHT_ID, { demo_mode: 'result' },
        );
    });

    it('does not gate a female read below the confirmation confidence threshold', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({
                genderRead: { likelyFemale: true, confidence: 0.69, reasons: ['근거 하나', '근거 둘', '근거 셋'] },
            }),
        })));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.textContent).not.toContain('판독 방향 확인');
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(container.textContent).toContain('상세 분석 보기');
    });

    it('tells the page the result sheet is on screen, and only for the result state', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(completeStatus())));
        const onBliteResultShown = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
                onBliteResultShown,
            }));
        });
        await settleUi();

        expect(onBliteResultShown).not.toHaveBeenCalled();
        await advance(20_000);
        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(onBliteResultShown).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent.mock.calls
            .filter(call => call[0] === 'precheckout_blite_result_viewed')).toHaveLength(1);

        // A parent that rerenders with a fresh callback identity — the ordinary result of
        // holding this announcement in parent state — must not re-announce or re-emit.
        for (let pass = 0; pass < 2; pass += 1) {
            await act(async () => {
                root.render(createElement(PrecheckoutImmersive, {
                    preflightId: PREFLIGHT_ID,
                    claimToken: null,
                    submittedAtMs: Date.parse(SUBMITTED_AT),
                    targetUsername: 'target',
                    onGoToPlans: vi.fn(),
                    onBliteResultShown: () => onBliteResultShown(),
                }));
            });
            await settleUi();
        }

        expect(container.querySelector('[data-precheckout-result]')).not.toBeNull();
        expect(onBliteResultShown).toHaveBeenCalledOnce();
        expect(analyticsMocks.trackPrecheckoutEvent.mock.calls
            .filter(call => call[0] === 'precheckout_blite_result_viewed')).toHaveLength(1);
    });

    it('announces from a layout effect so the page eyebrow never shares a frame with the sheet', () => {
        const source = readFileSync(join(process.cwd(), 'components/precheckout-immersive.tsx'), 'utf8');

        /**
         * The page withdraws its own heading eyebrow on this announcement, so the withdrawal
         * has to be committed in the same pass that mounts the sheet. A passive effect is a
         * frame too late: React hands that commit to the browser before flushing passive
         * effects, so both eyebrows could be painted together once on arrival.
         *
         * This is asserted against the source rather than by rendering, because the runtime
         * harness genuinely cannot see it: `act()` drains layout effects, passive effects and
         * the resulting re-render into one synchronous flush, which erases the task boundary a
         * real browser would paint at. Both spellings produce a byte-identical DOM timeline
         * under jsdom — verified by instrumenting one — so a render-based assertion here would
         * pass just as happily on the bug. `app/analyze/page.test.ts` pins its half of this
         * contract the same way.
         */
        expect(source).toContain('useLayoutEffect(() => {');
        const announcement = source.slice(source.indexOf('useLayoutEffect(() => {'));
        expect(announcement).toContain('onBliteResultShown?.();');
        // The announcement carries no analytics: emitting on the pre-paint path would put an
        // Amplitude call in front of the first frame for no reason.
        expect(announcement.slice(0, announcement.indexOf('}, ['))).not.toContain('emitPrecheckoutEvent');

        // Analytics stays passive, and keeps a guard of its own so the two cannot drift.
        const viewed = source.slice(source.indexOf('useEffect(() => {', source.indexOf('useLayoutEffect(() => {')));
        expect(viewed).toContain('resultViewedRef.current');
        expect(viewed).toContain('PRECHECKOUT_EVENTS.BLITE_RESULT_VIEWED');
        expect(source).toContain('const resultAnnouncedRef = useRef(false);');
        expect(source).toContain('const resultViewedRef = useRef(false);');
    });

    it('never announces a result sheet when the run ends in the neutral fallback', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(failedStatus())));
        const onBliteResultShown = vi.fn();

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
                onBliteResultShown,
            }));
        });
        await settleUi();
        await advance(120_000);

        expect(container.querySelector('[data-precheckout-fallback]')).not.toBeNull();
        expect(onBliteResultShown).not.toHaveBeenCalled();
    });

    it('renders the candidate range with a tilde and a generic feed caption without the exact post count', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
            ...completeStatus(),
            dto: validDto({ candidateRange: { min: 34, max: 80 }, postCount: 47 }),
        })));

        await act(async () => {
            root.render(createElement(PrecheckoutImmersive, {
                preflightId: PREFLIGHT_ID,
                claimToken: null,
                submittedAtMs: Date.parse(SUBMITTED_AT),
                targetUsername: 'target',
                onGoToPlans: vi.fn(),
            }));
        });
        await settleUi();
        await advance(20_000);

        expect(container.textContent).toContain('34~80명');
        expect(container.textContent).not.toContain('34 – 80명');
        expect(container.textContent).not.toContain('34-80명');
        expect(container.textContent).not.toContain('최근 게시물들에서 확인한 패턴');
        expect(container.textContent).not.toContain('47개');
    });
});
