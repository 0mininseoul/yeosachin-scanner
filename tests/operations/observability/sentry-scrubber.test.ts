import { describe, expect, it } from 'vitest';
import {
    scrubSentryEvent,
    scrubBrowserSentryEvent,
    scrubSentryBreadcrumb,
    scrubSentrySpan,
    scrubSentryTransaction,
} from '../../../lib/observability/sentry-scrubber';

describe('Sentry privacy scrubber', () => {
    it('removes NICEPAY billing identifiers from HTTP paths and metadata', () => {
        const result = scrubSentryBreadcrumb({
            message: 'POST https://api.nicepay.co.kr/v1/subscribe/sample-private-id/payments',
            data: { path: '/v1/subscribe/sample-private-id/expire', bid: 'sample-private-id' },
        });
        expect(JSON.stringify(result)).not.toContain('sample-private-id');
        expect(result.message).toContain('/v1/subscribe/[Filtered]/payments');
    });

    it('drops the known external WebKit bridge error from an app URL', () => {
        const result = scrubSentryEvent({
            type: undefined,
            exception: {
                values: [{
                    type: 'TypeError',
                    value: "undefined is not an object (evaluating 'window.webkit.messageHandlers')",
                    stacktrace: {
                        frames: [{
                            filename: 'app:///',
                            function: 'sendDataToNative',
                        }],
                    },
                }],
            },
        });

        expect(result).toBeNull();
    });

    it('drops the Android bridge exception only with the injected performance logger frame', () => {
        const event = {
            type: undefined,
            exception: {
                values: [{
                    type: 'Error',
                    value: 'Error invoking postMessage: Java object is gone',
                    stacktrace: {
                        frames: [{ filename: 'app://navigation_performance_logger_android', function: 'sendDataToNative' }],
                    },
                }],
            },
        };

        expect(scrubBrowserSentryEvent(event)).toBeNull();
        expect(scrubSentryEvent(event)).not.toBeNull();
        event.exception.values[0].stacktrace.frames[0].filename = 'app:///_next/static/chunks/app.js';
        expect(scrubBrowserSentryEvent(event)).not.toBeNull();
    });

    it('drops iOS in-app browser host-global errors only when no frame is in our build chunks', () => {
        // Shapes of Sentry AI-BARAM-DETECTOR-S/T: WebKit reports scripts the host app injects
        // with the page URL itself, so every frame points at the document, not /_next/.
        const event = (value: string, functions: Array<string | undefined>) => ({
            type: undefined,
            exception: {
                values: [{
                    type: 'TypeError',
                    value,
                    mechanism: { type: 'auto.browser.global_handlers.onerror', handled: false },
                    stacktrace: {
                        frames: functions.map((fn, index) => ({
                            filename: 'app:///cherry/start',
                            function: fn,
                            lineno: 1,
                            colno: 51 + index,
                        })),
                    },
                }],
            },
        });
        const META = "undefined is not an object (evaluating 'window._META.IABInnerFrame')";
        const meta = event(META, ['global code', '?']);
        const webkit = event("undefined is not an object (evaluating 'window.webkit.messageHandlers')", ['T', 'M', '?']);
        // The SDK swaps only the origin, so the page query can remain on the frame.
        webkit.exception.values[0].stacktrace.frames[2].filename = 'app:///cherry/start?fbclid=x';

        expect(scrubBrowserSentryEvent(meta)).toBeNull();
        expect(scrubBrowserSentryEvent(webkit)).toBeNull();
        expect(scrubSentryEvent(meta)).not.toBeNull();

        const mixed = event(META, ['M', 'loadCherry']);
        mixed.exception.values[0].stacktrace.frames[1].filename = 'app:///_next/static/chunks/app.js';
        expect(scrubBrowserSentryEvent(mixed)).not.toBeNull();
        expect(scrubBrowserSentryEvent(event("undefined is not an object (evaluating 'result.items')", ['M']))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event(META, []))).not.toBeNull();
        const otherMechanism = event(META, ['M']);
        otherMechanism.exception.values[0].mechanism = { type: 'generic', handled: false };
        expect(scrubBrowserSentryEvent(otherMechanism)).not.toBeNull();
        const handled = event(META, ['M']);
        handled.exception.values[0].mechanism = { type: 'auto.browser.global_handlers.onerror', handled: true };
        expect(scrubBrowserSentryEvent(handled)).not.toBeNull();
    });

    it('drops the stackless browser teardown rejection while preserving other aborts and handled errors', () => {
        const exception = {
            type: 'AbortError',
            value: 'Promise was rejected because the browsing context is going away',
            mechanism: { type: 'auto.browser.global_handlers.onunhandledrejection', handled: false },
        };
        const event = { type: undefined, exception: { values: [exception] } };

        expect(scrubBrowserSentryEvent(event)).toBeNull();
        expect(scrubSentryEvent(event)).not.toBeNull();
        expect(scrubBrowserSentryEvent({
            ...event,
            exception: { values: [{ ...exception, value: 'The operation was aborted.' }] },
        })).not.toBeNull();
        expect(scrubBrowserSentryEvent({
            ...event,
            exception: { values: [{ ...exception, mechanism: { type: 'generic', handled: true } }] },
        })).not.toBeNull();
        expect(scrubBrowserSentryEvent({
            ...event,
            exception: { values: [{ ...exception, stacktrace: { frames: [{ filename: 'app:///app.js' }] } }] },
        })).not.toBeNull();
    });

    it('drops a stackless bare { code, message } rejection from outside the app only', () => {
        // Shape of Sentry AI-BARAM-DETECTOR-V: desktop Chrome on page load, no stack, and the SDK keeps the
        // rejected object in extra.__serialized__. This app never rejects with that bare shape.
        const exception = {
            type: 'UnhandledRejection',
            value: 'Object captured as promise rejection with keys: code, message',
            mechanism: { type: 'auto.browser.global_handlers.onunhandledrejection', handled: false, synthetic: true },
        };
        const event = (serialized: unknown, overrides: Record<string, unknown> = {}) => ({
            type: undefined,
            exception: { values: [{ ...exception, ...overrides }] },
            extra: { __serialized__: serialized },
        });

        expect(scrubBrowserSentryEvent(event({ code: 4001, message: 'User rejected the request.' }))).toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 'UNAUTHORIZED', message: 'denied' }))).toBeNull();
        expect(scrubSentryEvent(event({ code: 4001, message: 'x' }))).not.toBeNull();

        // Anything else keeps reporting: other keys, non-primitive values, a stack, a handled or other mechanism.
        expect(scrubBrowserSentryEvent(event({ code: 1, message: 'x', data: {} }, {
            value: 'Object captured as promise rejection with keys: code, data, message',
        }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 1, error: 'x' }, {
            value: 'Object captured as promise rejection with keys: code, error',
        }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: { nested: true }, message: 'x' }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 1, message: { text: 'x' } }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event(undefined))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 1, message: 'x' }, {
            stacktrace: { frames: [{ filename: 'app:///_next/static/chunks/app.js' }] },
        }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 1, message: 'x' }, {
            mechanism: { type: 'auto.browser.global_handlers.onunhandledrejection', handled: true },
        }))).not.toBeNull();
        expect(scrubBrowserSentryEvent(event({ code: 1, message: 'x' }, {
            mechanism: { type: 'generic', handled: false },
        }))).not.toBeNull();
    });

    it('preserves matched build source-map references only in browser stack metadata', () => {
        const chunk = 'app:///_next/static/chunks/7716-5470c3e23653748e.js';
        const debugId = '123e4567-e89b-42d3-a456-426614174000';
        const otherChunk = 'app:///_next/static/chunks/2444-1111c3e236537488.js';
        const urlWithSecret = `${chunk}?token=secret-that-must-not-leak`;
        const image = { type: 'sourcemap' as const, code_file: chunk, debug_id: debugId };
        const event = {
            type: undefined,
            message: debugId,
            debug_meta: { images: [
                image,
                { ...image, code_file: otherChunk },
                { ...image, code_file: urlWithSecret },
            ] },
            exception: { values: [
                { stacktrace: { frames: [{ filename: chunk }, { filename: urlWithSecret }] } },
            ] },
        };

        const result = scrubBrowserSentryEvent(event);
        expect(result?.debug_meta).toEqual({ images: [image] });
        expect(result?.exception?.values?.[0].stacktrace?.frames?.[0].filename).toBe(chunk);
        expect(result?.message).not.toContain(debugId);
        expect(JSON.stringify(result)).not.toContain('secret-that-must-not-leak');
        expect(JSON.stringify(scrubSentryEvent(event))).not.toContain(debugId);
    });

    it('removes request/user PII and recursively redacts secrets from events and breadcrumbs', () => {
        const webhook = 'https://discord.com/api/webhooks/123/very-secret';
        const discordChannelUrl = 'https://discord.com/api/v10/channels/1525023310675710092/messages';
        const sentryHookUrl = 'https://example.test/api/webhooks/sentry/path-secret-12345678901234567890';
        const result = scrubSentryEvent({
            type: undefined,
            message: 'login user@example.com Basic dXNlcjpwYXNz token=top-secret id_token=eyJhbGciOiJIUzI1Ni.abcde.zyxwv code=oauth-code state=oauth-state code_verifier=oauth-verifier-secret DOB=19940102 birthyear 1994; harmless error code 42',
            user: { id: '123e4567-e89b-42d3-a456-426614174000', email: 'user@example.com' },
            request: { url: 'https://example.test/?token=top-secret', headers: { authorization: 'Bearer top-secret' } },
            extra: { password: 'nope' },
            tags: {
                run_id: 'analysis-run-raw',
                requestId: 'request-raw',
                candidateKey: 'candidate-raw',
                accountIdentifier: 'account-raw',
            },
            contexts: { custom: { birthyear: '1994' } },
            breadcrumbs: [{
                category: 'fetch',
                message: `sent ${webhook} ${discordChannelUrl} ${sentryHookUrl} Cookie: sb-access-token=session-secret for user@example.com state=breadcrumb-state DOB=19940102`,
                data: {
                    cookie: 'session=secret',
                    profile_image: 'https://scontent-icn1-1.cdninstagram.com/private/image.jpg',
                    nested: { authorization: 'Digest secret', phone: '010-1234-5678' },
                },
            }],
            exception: { values: [{ type: 'Error', value: 'failed user@example.com 1994-01-02' }] },
        });
        const serialised = JSON.stringify(result);

        expect(result?.user).toBeUndefined();
        expect(result?.request).toBeUndefined();
        expect(result?.extra).toBeUndefined();
        expect(result?.contexts).toBeUndefined();
        expect(serialised).not.toContain('user@example.com');
        expect(serialised).not.toContain('top-secret');
        expect(serialised).not.toContain('session-secret');
        expect(serialised).not.toContain('dXNlcjpwYXNz');
        expect(serialised).not.toContain('eyJhbGciOiJIUzI1Ni.abcde.zyxwv');
        expect(serialised).not.toContain('010-1234-5678');
        expect(serialised).not.toContain('1994-01-02');
        expect(serialised).not.toContain(webhook);
        expect(serialised).not.toContain(discordChannelUrl);
        expect(serialised).not.toContain(sentryHookUrl);
        expect(serialised).not.toContain('cdninstagram.com');
        expect(serialised).not.toContain('423e4567-e89b-42d3-a456-426614174000');
        expect(serialised).not.toContain('analysis-run-raw');
        expect(serialised).not.toContain('request-raw');
        expect(serialised).not.toContain('candidate-raw');
        expect(serialised).not.toContain('account-raw');
        expect(serialised).not.toContain('oauth-code');
        expect(serialised).not.toContain('oauth-state');
        expect(serialised).not.toContain('oauth-verifier-secret');
        expect(serialised).not.toContain('breadcrumb-state');
        expect(serialised).not.toContain('19940102');
        expect(serialised).not.toContain('birthyear 1994');
        expect(serialised).toContain('harmless error code 42');
    });

    it('scrubs transaction URL/query attributes and child span descriptions before tracing transport', () => {
        const transaction = scrubSentryTransaction({
            type: 'transaction',
            transaction: '/auth/callback?token=secret&email=user@example.com&code=oauth-code&state=oauth-state',
            request: { url: 'https://example.test/?session=secret' },
            spans: [{
                trace_id: 'a'.repeat(32),
                span_id: 'b'.repeat(16),
                start_timestamp: 1,
                data: {
                    'http.url': 'https://discord.com/api/webhooks/123/secret?thread_id=private',
                    authorization: 'Basic private',
                    analysisRunId: 'analysis-run-raw',
                    preflight_key: 'preflight-raw',
                    targetId: 'target-raw',
                    'http.target': '/auth/callback?code=span-code&code_challenge=challenge&DOB=19940102',
                },
                description: 'GET https://scontent.cdninstagram.com/avatar.jpg?token=private',
            }],
        });
        const span = scrubSentrySpan({
            trace_id: 'c'.repeat(32), span_id: 'd'.repeat(16), start_timestamp: 1,
            data: { 'http.target': '/x?access_token=private&state=span-state', cookie: 'a=b' },
            description: 'birthyear 1994',
        });
        const serialised = JSON.stringify({ transaction, span });

        expect(serialised).not.toContain('secret');
        expect(serialised).not.toContain('user@example.com');
        expect(serialised).not.toContain('discord.com');
        expect(serialised).not.toContain('cdninstagram.com');
        expect(serialised).not.toContain('private');
        expect(serialised).not.toContain('analysis-run-raw');
        expect(serialised).not.toContain('preflight-raw');
        expect(serialised).not.toContain('target-raw');
        expect(serialised).not.toContain('oauth-code');
        expect(serialised).not.toContain('oauth-state');
        expect(serialised).not.toContain('span-code');
        expect(serialised).not.toContain('challenge');
        expect(serialised).not.toContain('span-state');
        expect(serialised).not.toContain('19940102');
        expect(serialised).not.toContain('birthyear 1994');
    });

    it('drops OAuth credential object keys across every public scrub entrypoint', () => {
        const raw = {
            code: 'oauth-code-raw',
            state: 'oauth-state-raw',
            authorizationCode: 'authorization-code-raw',
            code_verifier: 'verifier-raw',
            codeChallenge: 'challenge-raw',
        };
        const event = scrubSentryEvent({ type: undefined, tags: raw });
        const breadcrumb = scrubSentryBreadcrumb({ category: 'oauth', data: raw });
        const transaction = scrubSentryTransaction({ type: 'transaction', tags: raw, contexts: { custom: raw } });
        const span = scrubSentrySpan({
            trace_id: 'e'.repeat(32), span_id: 'f'.repeat(16), start_timestamp: 1, data: raw,
        });
        const serialised = JSON.stringify({ event, breadcrumb, transaction, span });

        for (const value of Object.values(raw)) expect(serialised).not.toContain(value);
    });
});
