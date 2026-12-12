import * as Sentry from '@sentry/nextjs';
import { sentryOptions } from './lib/observability/sentry-config';
import { isDevUiTelemetryDisabled } from './lib/constants/dev-ui';

if (!isDevUiTelemetryDisabled()) Sentry.init(sentryOptions({
    browser: true,
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    traceRate: process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE,
    enabled: process.env.NEXT_PUBLIC_SENTRY_ENABLED,
}));

export const onRouterTransitionStart = isDevUiTelemetryDisabled()
    ? () => undefined
    : Sentry.captureRouterTransitionStart;
