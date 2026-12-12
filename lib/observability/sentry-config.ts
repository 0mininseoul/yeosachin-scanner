import {
    scrubBrowserSentryEvent,
    scrubSentryBreadcrumb,
    scrubSentryEvent,
    scrubSentrySpan,
    scrubSentryTransaction,
} from './sentry-scrubber';
import { isDevUiTelemetryDisabled } from '../constants/dev-ui';

function sampleRate(value: string | undefined, fallback: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

export function sentryEnvironment(browser = false): 'development' | 'preview' | 'production' {
    const environment = browser ? process.env.NEXT_PUBLIC_VERCEL_ENV : process.env.VERCEL_ENV;
    if (environment === 'production' || environment === 'preview') return environment;
    return 'development';
}

export function sentryOptions(options: {
    dsn: string | undefined;
    traceRate: string | undefined;
    enabled: string | undefined;
    browser?: true;
}) {
    const environment = sentryEnvironment(options.browser);
    return {
        dsn: options.dsn,
        enabled: !isDevUiTelemetryDisabled() && Boolean(options.dsn) && options.enabled === 'true',
        environment,
        sendDefaultPii: false,
        tracesSampleRate: sampleRate(
            options.traceRate,
            environment === 'production' ? 0.05 : environment === 'preview' ? 0.1 : 0,
        ),
        beforeSend: options.browser ? scrubBrowserSentryEvent : scrubSentryEvent,
        beforeSendTransaction: scrubSentryTransaction,
        beforeSendSpan: scrubSentrySpan,
        beforeBreadcrumb: scrubSentryBreadcrumb,
    };
}
