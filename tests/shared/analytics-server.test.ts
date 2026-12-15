import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitAnalysisLifecycleEvent, prepareOAuthCheckoutEvents } from '../../lib/services/analytics-server';

const REQUEST_ID = '123e4567-e89b-42d3-a456-426614174001';
const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const PREFLIGHT_ID = '123e4567-e89b-42d3-a456-426614174003';

describe('server analysis lifecycle analytics', () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each(['DEPLOYMENT_ROLE', 'NEXT_PUBLIC_DEPLOYMENT_ROLE'])('does no ledger or HTTP work for a Dev marker: %s', async marker => {
        vi.stubEnv(marker, 'dev');
        const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
        const fetchImpl = vi.fn();
        await expect(emitAnalysisLifecycleEvent({ requestId: REQUEST_ID, eventName: 'analysis_started' }, {
            client: { rpc }, fetchImpl, apiKey: 'server-api-key',
        })).resolves.toBe(false);
        expect(rpc).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('claims a durable event and sends only allowlisted UUID properties', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({
                data: [{
                    request_id: REQUEST_ID,
                    event_name: 'analysis_completed',
                    user_id: USER_ID,
                    plan_id: 'standard',
                    preflight_id: PREFLIGHT_ID,
                    occurred_at: '2026-08-05T00:00:00.000Z',
                    insert_id: `analysis:${REQUEST_ID}:analysis_completed`,
                    duration_ms: 12_345,
                    error_code: null,
                }],
                error: null,
            })
            .mockResolvedValueOnce({ data: [], error: null });
        const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));

        await expect(emitAnalysisLifecycleEvent({
            requestId: REQUEST_ID,
            eventName: 'analysis_completed',
        }, {
            client: { rpc },
            fetchImpl,
            apiKey: 'server-api-key',
        })).resolves.toBe(true);

        expect(rpc).toHaveBeenNthCalledWith(1, 'claim_analysis_lifecycle_event', {
            p_request_id: REQUEST_ID,
            p_event_name: 'analysis_completed',
            p_error_code: null,
        });
        const body = JSON.parse(fetchImpl.mock.calls[0][1].body as string);
        expect(body.events).toEqual([expect.objectContaining({
            event_type: 'analysis_completed',
            user_id: USER_ID,
            insert_id: `analysis:${REQUEST_ID}:analysis_completed`,
            event_properties: {
                request_id: REQUEST_ID,
                plan_id: 'standard',
                preflight_id: PREFLIGHT_ID,
                duration_ms: 12_345,
            },
        })]);
        expect(JSON.stringify(body)).not.toMatch(/email|phone|instagram|token|url|target/);
        expect(rpc).toHaveBeenNthCalledWith(2, 'mark_analysis_lifecycle_event_sent', {
            p_request_id: REQUEST_ID,
            p_event_name: 'analysis_completed',
        });
    });

    it('keeps the Pro plan id on a server lifecycle event', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({
                data: [{
                    request_id: REQUEST_ID,
                    event_name: 'analysis_completed',
                    user_id: USER_ID,
                    plan_id: 'pro',
                    preflight_id: PREFLIGHT_ID,
                    occurred_at: '2026-08-05T00:00:00.000Z',
                    insert_id: `analysis:${REQUEST_ID}:analysis_completed`,
                    duration_ms: 1_000,
                    error_code: null,
                }],
                error: null,
            })
            .mockResolvedValueOnce({ data: [], error: null });
        const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));

        await expect(emitAnalysisLifecycleEvent({
            requestId: REQUEST_ID,
            eventName: 'analysis_completed',
        }, { client: { rpc }, fetchImpl, apiKey: 'server-api-key' })).resolves.toBe(true);

        const body = JSON.parse(fetchImpl.mock.calls[0][1].body as string);
        expect(body.events[0].event_properties.plan_id).toBe('pro');
    });

    it('fails open when Amplitude cannot be reached', async () => {
        const rpc = vi.fn().mockResolvedValue({
            data: [{
                request_id: REQUEST_ID,
                event_name: 'analysis_failed',
                user_id: USER_ID,
                plan_id: 'basic',
                preflight_id: null,
                occurred_at: '2026-08-05T00:00:00.000Z',
                insert_id: `analysis:${REQUEST_ID}:analysis_failed`,
                duration_ms: 1,
                error_code: 'PROVIDER_TEMPORARY_FAILURE',
            }],
            error: null,
        });
        const fetchImpl = vi.fn().mockRejectedValue(new Error('network details'));

        await expect(emitAnalysisLifecycleEvent({
            requestId: REQUEST_ID,
            eventName: 'analysis_failed',
            errorCode: 'PROVIDER_TEMPORARY_FAILURE',
        }, {
            client: { rpc },
            fetchImpl,
            apiKey: 'server-api-key',
        })).resolves.toBe(false);
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it('does not attach a completion duration to the admission event', async () => {
        const rpc = vi.fn().mockResolvedValue({
            data: [{
                request_id: REQUEST_ID,
                event_name: 'analysis_started',
                user_id: USER_ID,
                plan_id: 'basic',
                preflight_id: PREFLIGHT_ID,
                occurred_at: '2026-08-05T00:00:00.000Z',
                insert_id: `analysis:${REQUEST_ID}:analysis_started`,
                duration_ms: 42,
                error_code: null,
            }],
            error: null,
        });
        const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));

        await expect(emitAnalysisLifecycleEvent({
            requestId: REQUEST_ID,
            eventName: 'analysis_started',
        }, {
            client: { rpc },
            fetchImpl,
            apiKey: 'server-api-key',
        })).resolves.toBe(true);

        const body = JSON.parse(fetchImpl.mock.calls[0][1].body as string);
        expect(body.events[0].event_properties).toEqual({
            request_id: REQUEST_ID,
            plan_id: 'basic',
            preflight_id: PREFLIGHT_ID,
        });
    });
});


it('preserves the checkout browser session and defers analytics on the OAuth redirect', async () => {
    vi.stubEnv('NEXT_PUBLIC_AMPLITUDE_API_KEY', 'checkout-test-key');
    const send = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', send);
    try {
        const time = Date.now();
        const cookie = Buffer.from(encodeURIComponent(JSON.stringify({
            deviceId: 'synthetic-device', sessionId: time - 2000, lastEventTime: time - 1000,
        }))).toString('base64');
        const headers = { cookie: `AMP_checkout-t=${cookie}` };
        const input = {
            userId: USER_ID, attemptId: '123e4567-e89b-42d3-a456-426614174004', preflightId: PREFLIGHT_ID, provider: 'kakao',
            planId: 'basic' as const, amountKrw: 4900, authCompletedAt: time,
        };
        expect(prepareOAuthCheckoutEvents(new Request('https://example.test/auth/callback', {
            headers: { ...headers, 'Sec-GPC': '1' },
        }), input)).toBeNull();
        const prepared = prepareOAuthCheckoutEvents(new Request('https://example.test/auth/callback', { headers }), input);
        expect(prepared?.time).toBe(time);
        expect(send).not.toHaveBeenCalled();
        await prepared?.deliver();
        const body = JSON.parse(send.mock.calls[0]?.[1]?.body);
        expect(body.events).toMatchObject([
            { user_id: USER_ID, device_id: 'synthetic-device', session_id: time - 2000,
                event_type: 'auth_completed', event_properties: { provider: 'kakao' }, time },
            { user_id: USER_ID, device_id: 'synthetic-device', session_id: time - 2000,
                event_type: 'checkout_redirected', event_properties: { plan_id: 'basic', preflight_id: PREFLIGHT_ID, amount_krw: 4900 } },
        ]);
    } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    }
});
