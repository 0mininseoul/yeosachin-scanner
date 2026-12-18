import type { Exception, SpanJSON, TransactionEvent } from '@sentry/core';
import type { Breadcrumb, ErrorEvent } from '@sentry/nextjs';

const REDACTED = '[Filtered]';
const SENSITIVE_KEY = /(?:^bid$|billing[_-]?key|ciphertext|pass(?:word)?|otp|authorization(?:[_-]?code)?|code(?:[_-]?(?:verifier|challenge))?|state|cookie|token|secret|session|email|e-?mail|phone|birth(?:year|date)?|user[_-]?id|account[_-]?id|(?:analysis|candidate|target|preflight|suspect)[_-]?(?:id|key|run)?|run[_-]?id|request[_-]?id|instagram|profile(?:[_-]?image)?|webhook|supabase|discord)/iu;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const PHONE = /(?<!\d)(?:\+?\d[\d ()-]{7,}\d)(?!\d)/gu;
const BIRTHDATE = /\b(?:19|20)\d{2}[-/.](?:0[1-9]|1[0-2])[-/.](?:0[1-9]|[12]\d|3[01])\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu;
const AUTHORIZATION_VALUE = /\b(?:authorization\s*[:=]\s*)?(?:basic|bearer|digest|hmac|negotiate|token|apikey)\s+[^\s,;]+/giu;
const SECRET_VALUE = /(?:\b(?:access|refresh|provider|id|service)[_-]?(?:token|key)|\b(?:api[_-]?key|password|otp|secret|session(?:[_-]?(?:id|key))?|supabase(?:[_-]?(?:key|token))?))\s*[:=]\s*[^\s,;]+/giu;
const COOKIE_VALUE = /\b(?:set[-_ ]?cookie|cookie(?:2)?)\s*[:=]\s*[^\n;]+(?:;[^\n]*)?/giu;
const QUERY_SECRET = /([?&](?:[^=&\s]*?(?:token|session|cookie|authorization|password|otp|secret|key|email|phone|dob|birth(?:year|date)?|code(?:[_-]?(?:verifier|challenge))?|state|user(?:[_-]?id)?|account(?:[_-]?id)?)[^=&\s]*)=)[^&#\s]*/giu;
const BARE_SECRET_ASSIGNMENT = /(\b(?:access[_-]?token|refresh[_-]?token|provider[_-]?token|id[_-]?token|service[_-]?key|supabase[_-]?(?:key|token)|token|session|cookie|authorization(?:[_-]?code)?|password|otp|secret|api[_-]?key|code(?:[_-]?(?:verifier|challenge))?|state|dob)=)[^\s&#,;]*/giu;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/gu;
const COMPACT_BIRTHDATE = /\b(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\b/g;
const CONTEXTUAL_BIRTHYEAR = /\b(?:birth[_ ]?year|dob)\s*[:=]?\s*(?:19|20)\d{2}\b/giu;
const DISCORD_WEBHOOK_URL = /https?:\/\/(?:canary\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/giu;
const DISCORD_API_URL = /https?:\/\/(?:canary\.)?discord(?:app)?\.com\/api\/v\d+\/channels\/[^\s"']+/giu;
const SENTRY_SERVICE_HOOK_URL = /https?:\/\/[^\s"']+\/api\/webhooks\/sentry\/[^\s/?#"']+(?:\?[^\s"']*)?/giu;
const INSTAGRAM_URL = /https?:\/\/[^\s"']*(?:instagram\.com|cdninstagram\.com|fbcdn\.net)[^\s"']*/giu;

// Globals that only an iOS in-app browser host (WKWebView bridge, Meta IAB) defines; this app never reads them.
const IN_APP_BROWSER_HOST_GLOBAL = /^undefined is not an object \(evaluating 'window\.(?:webkit|_META)\.[\w$.]+'\)$/u;

const BUILD_CHUNK = /^app:\/\/\/_next\/static\/chunks\/[a-z0-9][a-z0-9_-]{0,79}-[a-f0-9]{12,32}\.js$/i;
const BUILD_DEBUG_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function isExternalWebKitBridgeError(event: ErrorEvent): boolean {
    return event.exception?.values?.some(exception =>
        exception.value?.includes('window.webkit.messageHandlers')
        && exception.stacktrace?.frames?.some(frame =>
            frame.filename?.startsWith('app:///')
            && frame.function === 'sendDataToNative'
        )
    ) ?? false;
}

// A script outside the app (seen from desktop Chrome on page load, most likely an extension) rejects with
// a bare { code, message } object. This app never rejects with that shape: its API errors are { code, error }.
function isBareCodeMessageRejection(exception: Exception, serialized: unknown): boolean {
    if (exception.type !== 'UnhandledRejection'
        || exception.value !== 'Object captured as promise rejection with keys: code, message'
        || exception.mechanism?.type !== 'auto.browser.global_handlers.onunhandledrejection'
        || exception.mechanism.handled !== false
        || exception.stacktrace?.frames?.length
        || !serialized || typeof serialized !== 'object' || Array.isArray(serialized)) {
        return false;
    }
    const { code, message, ...rest } = serialized as Record<string, unknown>;
    return Object.keys(rest).length === 0
        && (typeof code === 'number' || typeof code === 'string')
        && typeof message === 'string';
}

function scrubString(value: string): string {
    return value
        .replace(/(\/v1\/subscribe\/)[^/?#\s]+/giu, '$1[Filtered]')
        .replace(DISCORD_WEBHOOK_URL, REDACTED)
        .replace(DISCORD_API_URL, REDACTED)
        .replace(SENTRY_SERVICE_HOOK_URL, REDACTED)
        .replace(INSTAGRAM_URL, REDACTED)
        .replace(COOKIE_VALUE, REDACTED)
        .replace(AUTHORIZATION_VALUE, REDACTED)
        .replace(QUERY_SECRET, '$1[Filtered]')
        .replace(BARE_SECRET_ASSIGNMENT, '$1[Filtered]')
        .replace(JWT, REDACTED)
        .replace(EMAIL, REDACTED)
        .replace(PHONE, REDACTED)
        .replace(BIRTHDATE, REDACTED)
        .replace(COMPACT_BIRTHDATE, REDACTED)
        .replace(CONTEXTUAL_BIRTHYEAR, REDACTED)
        .replace(UUID, REDACTED)
        .replace(SECRET_VALUE, REDACTED);
}

function scrubValue(value: unknown, depth = 0): unknown {
    if (depth > 8) return REDACTED;
    if (typeof value === 'string') return scrubString(value);
    if (Array.isArray(value)) return value.map(item => scrubValue(item, depth + 1));
    if (!value || typeof value !== 'object') return value;

    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .filter(([key]) => !SENSITIVE_KEY.test(key))
            .map(([key, child]) => [key, scrubValue(child, depth + 1)]),
    );
}

/**
 * A deny-by-default privacy boundary shared by browser, Node, and edge Sentry SDKs.
 * Automatic request/user data is removed before transport; recursively scrubbed values
 * cover exception messages and manually-added breadcrumbs as a second line of defense.
 */
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent | null {
    // This originates in a native WebView bridge outside the served application.
    // Drop only the exact bridge signature so it cannot create noisy dev issues.
    if (isExternalWebKitBridgeError(event)) return null;

    const sanitized = scrubValue(event) as ErrorEvent;
    delete sanitized.user;
    delete sanitized.request;
    delete sanitized.extra;
    delete sanitized.contexts;
    delete sanitized.sdkProcessingMetadata;

    if (sanitized.breadcrumbs) {
        sanitized.breadcrumbs = sanitized.breadcrumbs.map(breadcrumb => ({
            ...breadcrumb,
            data: scrubValue(breadcrumb.data) as Record<string, unknown> | undefined,
            message: breadcrumb.message ? scrubString(breadcrumb.message) : undefined,
        }));
    }
    return sanitized;
}

// Keep only the SDK's source-map image fields for hashed Next.js build chunks
// referenced by this exception. Never restore arbitrary URLs, UUIDs or metadata.
function restoreBrowserSourceMaps(event: ErrorEvent, sanitized: ErrorEvent): void {
    delete sanitized.debug_meta;
    const frames = event.exception?.values?.flatMap(value => value.stacktrace?.frames ?? []) ?? [];
    const buildPaths = new Set(frames.flatMap(frame => [frame.filename, frame.abs_path]));
    const images = (event.debug_meta?.images ?? []).flatMap(image =>
        image.type === 'sourcemap'
        && BUILD_CHUNK.test(image.code_file)
        && BUILD_DEBUG_ID.test(image.debug_id)
        && buildPaths.has(image.code_file)
            ? [{ type: image.type, code_file: image.code_file, debug_id: image.debug_id }]
            : []
    );
    if (images.length === 0) return;
    sanitized.debug_meta = { images };

    const mappedPaths = new Set(images.map(image => image.code_file));
    event.exception?.values?.forEach((value, exceptionIndex) => {
        const sanitizedFrames = sanitized.exception?.values?.[exceptionIndex]?.stacktrace?.frames;
        value.stacktrace?.frames?.forEach((frame, index) => {
            const sanitizedFrame = sanitizedFrames?.[index];
            if (!sanitizedFrame) return;
            if (frame.filename && mappedPaths.has(frame.filename)) sanitizedFrame.filename = frame.filename;
            if (frame.abs_path && mappedPaths.has(frame.abs_path)) sanitizedFrame.abs_path = frame.abs_path;
        });
    });
}

export function scrubBrowserSentryEvent(event: ErrorEvent): ErrorEvent | null {
    const exceptions = event.exception?.values;
    const exception = exceptions?.length === 1 ? exceptions[0] : undefined;
    const frames = exception?.stacktrace?.frames;
    // This frame belongs to the in-app browser's native telemetry bridge.
    if (exception?.value === 'Error invoking postMessage: Java object is gone'
        && frames?.some(frame => frame.filename === 'app://navigation_performance_logger_android'
            && frame.function === 'sendDataToNative')) {
        return null;
    }
    // iOS WebKit attributes a script the host app injects to the page URL itself, so no frame
    // is in our /_next/ build chunks when the injected code reads a host global that is missing.
    if (exception?.type === 'TypeError'
        && IN_APP_BROWSER_HOST_GLOBAL.test(exception.value ?? '')
        && exception.mechanism?.type === 'auto.browser.global_handlers.onerror'
        && exception.mechanism.handled === false
        && frames?.length
        && frames.every(frame => frame.filename?.startsWith('app:///')
            && !frame.filename.startsWith('app:///_next/'))) {
        return null;
    }
    // WebKit rejects pending Web Lock promises when their browsing context is destroyed.
    if (exception?.type === 'AbortError'
        && exception.value === 'Promise was rejected because the browsing context is going away'
        && exception.mechanism?.type === 'auto.browser.global_handlers.onunhandledrejection'
        && exception.mechanism.handled === false
        && !frames?.length) {
        return null;
    }
    if (exception && isBareCodeMessageRejection(exception, event.extra?.__serialized__)) return null;
    const sanitized = scrubSentryEvent(event);
    if (sanitized) restoreBrowserSourceMaps(event, sanitized);
    return sanitized;
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
    return {
        ...breadcrumb,
        data: scrubValue(breadcrumb.data) as Record<string, unknown> | undefined,
        message: breadcrumb.message ? scrubString(breadcrumb.message) : undefined,
    };
}

function scrubTraceEvent<T extends TransactionEvent>(event: T): T {
    const sanitized = scrubValue(event) as T;
    delete sanitized.user;
    delete sanitized.request;
    delete sanitized.extra;
    delete sanitized.contexts;
    delete sanitized.sdkProcessingMetadata;
    if (sanitized.transaction) sanitized.transaction = scrubString(sanitized.transaction);
    if (sanitized.spans) sanitized.spans = sanitized.spans.map(scrubSentrySpan);
    return sanitized;
}

/** Transactions have their own SDK pipeline and must not bypass request URL filtering. */
export function scrubSentryTransaction(event: TransactionEvent): TransactionEvent | null {
    return scrubTraceEvent(event);
}

/** Span attributes frequently contain HTTP URLs and request identifiers. */
export function scrubSentrySpan(span: SpanJSON): SpanJSON {
    const sanitized = scrubValue(span) as SpanJSON;
    if (sanitized.description) sanitized.description = scrubString(sanitized.description);
    sanitized.data = scrubValue(sanitized.data) as SpanJSON['data'];
    return sanitized;
}
