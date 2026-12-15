import { afterEach, describe, expect, it } from 'vitest';

import {
    ALLOWED_FIELD_NAMES,
    OPERATIONAL_ERROR_NAMES,
    sanitizeOperationalEvent,
    type OperationalEvent,
} from '../../../lib/observability/schema';

const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
const ORIGINAL_NODE_ENV = process.env['NODE_ENV'];
const mutableProcessEnv = process.env as Record<string, string | undefined>;

const UUIDS = {
    request: '01234567-89ab-4def-8123-456789abcdef',
    user: '11234567-89ab-4def-8123-456789abcdef',
    preflight: '21234567-89ab-4def-8123-456789abcdef',
    order: '31234567-89ab-4def-8123-456789abcdef',
    analysis: '41234567-89ab-4def-8123-456789abcdef',
} as const;

afterEach(() => {
    if (ORIGINAL_VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
    if (ORIGINAL_NODE_ENV === undefined) delete mutableProcessEnv.NODE_ENV;
    else mutableProcessEnv.NODE_ENV = ORIGINAL_NODE_ENV;
});

describe('sanitizeOperationalEvent', () => {
    it('does not register the retired checkout mode or server legacy fallback dimension', () => {
        expect(ALLOWED_FIELD_NAMES).not.toContain('checkout_mode');
        expect(OPERATIONAL_ERROR_NAMES).not.toContain('legacy_missing_target_hash');
        const sanitized = sanitizeOperationalEvent({
            event: 'earlybird.checkout_redirected',
            severity: 'info',
            fields: {
                checkout_mode: 'recovery',
                operation: 'checkout',
                disposition: 'redirected',
            },
        });
        expect(sanitized.fields).not.toHaveProperty('checkout_mode');
    });

    it.each([
        ['precheckout_blite.completed', 'apify', 'success', undefined],
        ['precheckout_blite.profile_collection_failed', 'apify', 'failure', 'PROVIDER_ERROR'],
        ['precheckout_blite.inference_failed', 'gemini', 'response_rejected', 'VALIDATION_ERROR'],
        ['precheckout_blite.finalizer_failed', 'supabase', 'fallback', 'PREFLIGHT_PERSISTENCE_ERROR'],
    ] as const)('keeps the bounded PII-free B-lite contract for %s', (
        event,
        provider,
        disposition,
        errorCode,
    ) => {
        const sanitized = sanitizeOperationalEvent({
            event,
            severity: errorCode ? 'error' : 'info',
            fields: {
                preflight_id: UUIDS.preflight,
                provider,
                operation: 'precheckout_blite',
                duration_ms: 125.75,
                disposition,
                error_code: errorCode,
                username: 'private_username',
                image_url: 'https://private.example/image.jpg',
                bio: 'private bio',
                caption: 'private caption',
                prompt: 'private prompt',
                model_output: 'private model output',
            },
        });

        expect(sanitized.message).toBe(event);
        expect(sanitized.fields).toMatchObject({
            event,
            preflight_id: UUIDS.preflight,
            provider,
            operation: 'precheckout_blite',
            duration_ms: 125.75,
            disposition,
            ...(errorCode ? { error_code: errorCode } : {}),
        });
        expect(JSON.stringify(sanitized)).not.toContain('private');
    });

    it.each([
        ['precheckout_blite.fallback_latched', 'terminal_before_48'],
        ['precheckout_blite.fallback_latched', 'unresolved_at_48'],
        ['precheckout_blite.fallback_latched', 'demo_error'],
        ['precheckout_blite.demo_completed', 'completed'],
        ['precheckout_blite.demo_failed', 'failed'],
    ] as const)('keeps the bounded fallback/SLA outcome %s:%s without provider dimensions', (
        event,
        disposition,
    ) => {
        const sanitized = sanitizeOperationalEvent({
            event,
            severity: event.endsWith('failed') ? 'error' : 'info',
            fields: {
                preflight_id: UUIDS.preflight,
                operation: 'precheckout_blite',
                duration_ms: 12_000,
                disposition,
                username: 'private_username',
                full_name: 'Private Full Name',
                bio: 'private bio',
                caption: 'private caption',
                url: 'https://private.example/profile',
                token: 'private token',
                email: 'buyer@example.com',
            },
        });

        expect(sanitized.message).toBe(event);
        expect(sanitized.fields).toMatchObject({
            event,
            preflight_id: UUIDS.preflight,
            operation: 'precheckout_blite',
            duration_ms: 12_000,
            disposition,
        });
        expect(sanitized.fields).not.toHaveProperty('provider');
        expect(JSON.stringify(sanitized)).not.toMatch(
            /private|buyer@example\.com/i,
        );
    });

    it('derives the envelope and preserves every allowed field with a safe value', () => {
        process.env.VERCEL_ENV = 'preview';

        const sanitized = sanitizeOperationalEvent({
            event: 'analysis_v2.worker_completed',
            severity: 'info',
            fields: {
                schema_version: 99,
                environment: 'attacker-controlled',
                service: 'another-service',
                event: 'overridden.event',
                severity: 'error',
                request_id: UUIDS.request,
                trace_id: '0123456789abcdef0123456789abcdef',
                route: '/api/analysis/v2/worker',
                method: 'POST',
                status: 202,
                duration_ms: 125.75,
                user_id: UUIDS.user,
                preflight_id: UUIDS.preflight,
                order_id: UUIDS.order,
                analysis_request_id: UUIDS.analysis,
                job_key: 'track:profile-ai:batch:17',
                target_instagram_id: 'Target.Account',
                candidate_instagram_id: 'Candidate_One',
                excluded_instagram_id: 'Excluded.Account',
                provider: 'apify',
                operation: 'profiles_batch',
                phase: 'terminalize',
                attempt: 2,
                result_count: 25,
                error_name: 'Error',
                error_code: 'SCRAPING_PROVIDER_QUOTA_ERROR',
                disposition: 'completed',
                retryable: false,
                estimated_cost_usd: 0.0125,
                input_count: 30,
                output_count: 25,
                model: 'gemini-2.5-flash',
                thinking_level: 'medium',
                prompt_tokens: 1_000,
                completion_tokens: 200,
                thinking_tokens: 50,
                fallback: true,
                queue_name: 'analysis-v2',
                progress: 75,
                plan_id: 'standard',
                amount_krw: 39_000,
            },
        });

        expect(sanitized.message).toBe('analysis_v2.worker_completed');
        expect(sanitized.fields).toEqual({
            schema_version: 1,
            environment: 'preview',
            service: 'yeosachin-web',
            event: 'analysis_v2.worker_completed',
            severity: 'info',
            request_id: UUIDS.request,
            trace_id: '0123456789abcdef0123456789abcdef',
            route: '/api/analysis/v2/worker',
            method: 'POST',
            status: 202,
            duration_ms: 125.75,
            user_id: UUIDS.user,
            preflight_id: UUIDS.preflight,
            order_id: UUIDS.order,
            analysis_request_id: UUIDS.analysis,
            job_key: 'track:profile-ai:batch:17',
            target_instagram_id: 'target.account',
            candidate_instagram_id: 'candidate_one',
            excluded_instagram_id: 'excluded.account',
            provider: 'apify',
            operation: 'profiles_batch',
            phase: 'terminalize',
            attempt: 2,
            result_count: 25,
            error_name: 'Error',
            error_code: 'SCRAPING_PROVIDER_QUOTA_ERROR',
            disposition: 'completed',
            retryable: false,
            estimated_cost_usd: 0.0125,
            input_count: 30,
            output_count: 25,
            model: 'gemini-2.5-flash',
            thinking_level: 'medium',
            prompt_tokens: 1_000,
            completion_tokens: 200,
            thinking_tokens: 50,
            fallback: true,
            queue_name: 'analysis-v2',
            progress: 75,
            plan_id: 'standard',
            amount_krw: 39_000,
        });
    });

    it('drops unknown, forbidden, and nested fields instead of recursively redacting them', () => {
        const forbidden = {
            email: 'buyer@example.com',
            phone: '+821012345678',
            name: 'Buyer Name',
            token: 'runtime-secret',
            auth: 'Bearer secret',
            authorization: 'Bearer secret',
            cookie: 'session=secret',
            signature: 'secret-signature',
            body: { target: 'private' },
            response: { raw: 'private' },
            payload: { raw: 'private' },
            comment: 'private comment',
            bio: 'private bio',
            caption: 'private caption',
            prompt: 'private prompt',
            image: 'https://cdn.example/private.jpg',
            media: ['https://cdn.example/private.jpg'],
            url: 'https://example.com/?secret=value',
            profile: { biography: 'private' },
            buyer: { email: 'buyer@example.com' },
            stack: 'secret stack',
            message: 'secret message',
            cause: new Error('secret cause'),
            unknown: 'must not pass',
            provider: { name: 'nested values never pass' },
            retryable: { value: true },
        };

        const sanitized = sanitizeOperationalEvent({
            event: 'http.route_completed',
            severity: 'warn',
            fields: forbidden,
        });

        expect(sanitized.fields).toEqual({
            schema_version: 1,
            environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
            service: 'yeosachin-web',
            event: 'http.route_completed',
            severity: 'warn',
        });
        expect(JSON.stringify(sanitized)).not.toContain('secret');
        expect(JSON.stringify(sanitized)).not.toContain('private');
    });

    it('bounds strings and rejects malformed event names, routes, identifiers, and Instagram IDs', () => {
        const sanitized = sanitizeOperationalEvent({
            event: `INVALID ${'x'.repeat(300)}`,
            severity: 'info',
            fields: {
                provider: 'p'.repeat(257),
                route: '/api/orders?buyer=private',
                request_id: 'request id with spaces',
                trace_id: 'not-a-trace-id',
                user_id: 'not-a-uuid',
                preflight_id: 'not-a-uuid',
                order_id: 'not-a-uuid',
                analysis_request_id: 'not-a-uuid',
                job_key: 'UPPERCASE:job',
                target_instagram_id: 'not-an-instagram-id!',
                candidate_instagram_id: 'x'.repeat(31),
                excluded_instagram_id: { username: 'nested' },
                plan_id: 'x'.repeat(257),
            },
        });

        expect(sanitized.message).toBe('operational.invalid_event');
        expect(sanitized.fields).toEqual({
            schema_version: 1,
            environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
            service: 'yeosachin-web',
            event: 'operational.invalid_event',
            severity: 'info',
        });
    });

    it('keeps only finite bounded numeric values and exact booleans', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'gemini.stage_completed',
            severity: 'debug',
            fields: {
                status: 600,
                duration_ms: Number.POSITIVE_INFINITY,
                attempt: -1,
                result_count: 1.5,
                estimated_cost_usd: Number.NaN,
                input_count: Number.MAX_SAFE_INTEGER,
                output_count: -1,
                prompt_tokens: 1_000_000_001,
                completion_tokens: 2.5,
                thinking_tokens: -10,
                progress: 101,
                amount_krw: 1_000_000_001,
                retryable: 'true',
                fallback: 1,
            },
        });

        expect(sanitized.fields).toEqual({
            schema_version: 1,
            environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
            service: 'yeosachin-web',
            event: 'gemini.stage_completed',
            severity: 'debug',
        });
    });

    it('extracts only a bounded error name and registered uppercase code', () => {
        const error = Object.assign(
            new Error('SCRAPING_TIMEOUT_ERROR: buyer@example.com token=secret'),
            {
                name: 'TimeoutError',
                code: 'SCRAPING_TIMEOUT_ERROR',
                stack: 'private stack',
                cause: new Error('private cause'),
                response: { body: 'private response' },
            },
        );

        const sanitized = sanitizeOperationalEvent({
            event: 'scraper.batch_failed',
            severity: 'error',
            fields: {
                error_name: 'CallerOverride',
                error_code: 'SECRET_TOKEN_VALUE',
            },
            error,
        });

        expect(sanitized.fields).toMatchObject({
            error_name: 'TimeoutError',
            error_code: 'SCRAPING_TIMEOUT_ERROR',
        });
        expect(Object.keys(sanitized.fields)).not.toContain('message');
        expect(Object.keys(sanitized.fields)).not.toContain('stack');
        expect(Object.keys(sanitized.fields)).not.toContain('cause');
        expect(JSON.stringify(sanitized)).not.toContain('buyer@example.com');
        expect(JSON.stringify(sanitized)).not.toContain('secret');
        expect(JSON.stringify(sanitized)).not.toContain('private');
    });

    it('accepts a registered code prefix from an Error message but not an arbitrary uppercase prefix', () => {
        const known = sanitizeOperationalEvent({
            event: 'scraper.batch_failed',
            severity: 'error',
            error: new Error('SCRAPING_SCHEMA_ERROR: raw provider response'),
        });
        const unknown = sanitizeOperationalEvent({
            event: 'scraper.batch_failed',
            severity: 'error',
            error: new Error('BUYER_PRIVATE_SECRET: raw provider response'),
        });

        expect(known.fields.error_code).toBe('SCRAPING_SCHEMA_ERROR');
        expect(unknown.fields.error_code).toBeUndefined();
    });

    it('keeps a registered stale-delivery fence source code and drops anything else', () => {
        const sanitize = (fenceSourceCode: string) => sanitizeOperationalEvent({
            event: 'analysis_v2.worker_completed',
            severity: 'info',
            fields: { disposition: 'stale_delivery', fence_source_code: fenceSourceCode },
        }).fields.fence_source_code;

        expect(sanitize('ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH'))
            .toBe('ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH');
        expect(sanitize('BUYER_PRIVATE_SECRET')).toBeUndefined();
    });

    it('accepts the repository registered operational subsystem codes', () => {
        for (const errorCode of [
            'AI_RATE_LIMIT_ERROR',
            'PROFILE_FETCH_PERSISTENCE_ERROR',
            'JOB_DISPATCH_NOT_READY',
            'INVALID_REQUEST',
            'PROVIDER_RATE_LIMITED',
        ]) {
            const sanitized = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                fields: { error_code: errorCode },
            });

            expect(sanitized.fields.error_code).toBe(errorCode);
        }
    });

    it('preserves exact registered V2 codes before applying sensitive segment denial', () => {
        const registeredCodes = [
            'AI_GENERATION_RESPONSE_REJECTED_ERROR',
            'ANALYSIS_V2_MEDIA_ARTIFACT_CONFIG_ERROR',
            'ANALYSIS_V2_PRIVATE_NAME_COUNT_DRIFT',
            'ANALYSIS_V2_PROFILE_MEDIA_STRUCTURAL_INCOMPLETE',
        ];

        for (const errorCode of registeredCodes) {
            const explicit = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                fields: { error_code: errorCode },
            });
            const property = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                error: Object.assign(new Error('safe failure'), { code: errorCode }),
            });
            const messagePrefix = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                error: new Error(`${errorCode}: raw failure detail`),
            });

            expect(explicit.fields.error_code).toBe(errorCode);
            expect(property.fields.error_code).toBe(errorCode);
            expect(messagePrefix.fields.error_code).toBe(errorCode);
        }
    });

    it('rejects sensitive exact error-code segments through every error input path', () => {
        const sensitiveCodes = [
            'AUTH_TOKEN_SECRET',
            'APIFY_TOKEN_PROVIDER_SECRET_ERROR',
            'AUTH_BUYER_EMAIL',
            'AUTH_BUYER_PHONE',
            'AUTH_COOKIE_ERROR',
            'AUTH_SIGNATURE_ERROR',
            'AUTH_AUTHORIZATION_ERROR',
            'AUTH_BODY_ERROR',
            'AUTH_RESPONSE_ERROR',
            'AUTH_PAYLOAD_ERROR',
            'AUTH_COMMENT_ERROR',
            'AUTH_BIO_ERROR',
            'AUTH_CAPTION_ERROR',
            'AUTH_PROMPT_ERROR',
            'AUTH_IMAGE_ERROR',
            'AUTH_MEDIA_ERROR',
            'AUTH_NAME_ERROR',
        ];

        for (const errorCode of sensitiveCodes) {
            const explicit = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                fields: { error_code: errorCode },
            });
            const property = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                error: Object.assign(new Error('safe failure'), { code: errorCode }),
            });
            const messagePrefix = sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                error: new Error(`${errorCode}: raw failure detail`),
            });

            expect(explicit.fields.error_code).toBeUndefined();
            expect(property.fields.error_code).toBeUndefined();
            expect(messagePrefix.fields.error_code).toBeUndefined();
        }
    });

    it('matches forbidden error-code words as exact segments only', () => {
        for (const errorCode of [
            'AUTH_USERNAME_INVALID',
            'PROFILE_FETCH_PERSISTENCE_ERROR',
            'AI_RATE_LIMIT_ERROR',
        ]) {
            expect(sanitizeOperationalEvent({
                event: 'analysis_v2.worker_failed',
                severity: 'error',
                fields: { error_code: errorCode },
            }).fields.error_code).toBe(errorCode);
        }
    });

    it('records a bounded preflight persistence category without retaining a database detail', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'preflight.failed',
            severity: 'error',
            fields: {
                operation: 'exclusion',
                disposition: 'failed',
                error_code: 'INTERNAL_ERROR',
            },
            error: new Error('PREFLIGHT_PERSISTENCE_ERROR: exclusion failed (PGRST202).'),
        });

        expect(sanitized.fields).toMatchObject({
            event: 'preflight.failed',
            operation: 'exclusion',
            disposition: 'failed',
            error_name: 'Error',
            error_code: 'PREFLIGHT_PERSISTENCE_ERROR',
        });
        expect(JSON.stringify(sanitized)).not.toContain('PGRST202');
    });

    it('accepts the bounded preflight request-block event', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'preflight.blocked',
            severity: 'info',
            fields: {
                operation: 'preflight',
                disposition: 'rate_limited',
                error_code: 'RATE_LIMITED',
            },
        });

        expect(sanitized.fields).toMatchObject({
            event: 'preflight.blocked',
            disposition: 'rate_limited',
            error_code: 'RATE_LIMITED',
        });
    });

    it('keeps a registered Pro plan_id on operational events', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'analysis_v2.worker_completed',
            severity: 'info',
            fields: { plan_id: 'Pro' },
        });

        expect(sanitized.fields).toMatchObject({ plan_id: 'pro' });
    });

    it('drops unregistered categorical values and broad-prefix error codes', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'attacker.secret_token',
            severity: 'warn',
            fields: {
                request_id: 'xaat-secret-token',
                provider: 'xaat-secret-token',
                operation: 'xaat-secret-token',
                phase: 'xaat-secret-token',
                disposition: 'xaat-secret-token',
                queue_name: 'xaat-secret-token',
                model: 'gemini-secret-token',
                thinking_level: 'secret',
                plan_id: 'secret-plan',
                error_name: 'SecretToken',
                error_code: 'AUTH_SKLIVEABC123',
            },
        });

        expect(sanitized.message).toBe('operational.invalid_event');
        expect(sanitized.fields).not.toHaveProperty('request_id');
        expect(sanitized.fields).not.toHaveProperty('provider');
        expect(sanitized.fields).not.toHaveProperty('operation');
        expect(sanitized.fields).not.toHaveProperty('phase');
        expect(sanitized.fields).not.toHaveProperty('disposition');
        expect(sanitized.fields).not.toHaveProperty('queue_name');
        expect(sanitized.fields).not.toHaveProperty('model');
        expect(sanitized.fields).not.toHaveProperty('thinking_level');
        expect(sanitized.fields).not.toHaveProperty('plan_id');
        expect(sanitized.fields).not.toHaveProperty('error_name');
        expect(sanitized.fields).not.toHaveProperty('error_code');
        expect(JSON.stringify(sanitized)).not.toContain('secret-token');
    });

    it('falls back from an unregistered runtime environment without reflecting it', () => {
        process.env.VERCEL_ENV = 'xaat-secret-token';

        const sanitized = sanitizeOperationalEvent({
            event: 'http.route_completed',
            severity: 'info',
        });

        expect(sanitized.fields.environment).toBe('development');
        expect(JSON.stringify(sanitized)).not.toContain('secret-token');
    });

    it('keeps progress fail-open diagnostics structured without raw transport details', () => {
        const sanitized = sanitizeOperationalEvent({
            event: 'analysis_v2.progress_fail_open',
            severity: 'warn',
            fields: {
                request_id: UUIDS.request,
                job_key: 'track:profiles:batch:0',
                operation: 'worker',
                phase: 'progress',
                error_code: 'ANALYSIS_V2_PROGRESS_REPORT_FAIL_OPEN',
                correlation: 'transport',
                disposition: 'fallback',
                retryable: true,
                error_message: 'connect ECONNREFUSED 127.0.0.1:5432',
            },
        });

        expect(sanitized.message).toBe('analysis_v2.progress_fail_open');
        expect(sanitized.fields).toMatchObject({
            request_id: UUIDS.request,
            job_key: 'track:profiles:batch:0',
            operation: 'worker',
            phase: 'progress',
            error_code: 'ANALYSIS_V2_PROGRESS_REPORT_FAIL_OPEN',
            correlation: 'transport',
            disposition: 'fallback',
            retryable: true,
        });
        expect(sanitized.fields).not.toHaveProperty('error_message');
        expect(JSON.stringify(sanitized)).not.toContain('ECONNREFUSED');
    });

    it('accepts the complete planned operational event vocabulary', () => {
        const eventNames = [
            'operational.invalid_event',
            'http.route_completed',
            'http.route_failed',
            'next.request_error',
            'auth.callback_completed',
            'auth.profile_sync_failed',
            'preflight.requested',
            'preflight.profile_collected',
            'preflight.completed',
            'preflight.blocked',
            'preflight.failed',
            'preflight.exclusion_decided',
            'earlybird.checkout_created',
            'earlybird.checkout_failed',
            'earlybird.checkout_redirected',
            'groble.webhook_received',
            'groble.webhook_finalized',
            'groble.webhook_rejected',
            'scraper.batch_completed',
            'scraper.batch_failed',
            'scraper.fallback_selected',
            'scraper.candidate_failed',
            'cloud_task.enqueue_completed',
            'cloud_task.enqueue_failed',
            'analysis_v2.worker_completed',
            'analysis_v2.worker_retry',
            'analysis_v2.worker_failed',
            'gemini.stage_completed',
            'gemini.stage_rate_limited',
            'gemini.stage_failed',
            'precheckout_blite.fallback_latched',
            'precheckout_blite.demo_completed',
            'precheckout_blite.demo_failed',
        ];

        for (const event of eventNames) {
            expect(sanitizeOperationalEvent({
                event,
                severity: 'info',
            }).message).toBe(event);
        }
    });

    it('uses a safe runtime severity when untyped input bypasses TypeScript', () => {
        const input = {
            event: 'next.request_error',
            severity: 'fatal',
        } as unknown as OperationalEvent;

        expect(sanitizeOperationalEvent(input).fields.severity).toBe('info');
    });
});
