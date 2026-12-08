'use client';

import { useEffect } from 'react';
import { CHERRY_EVENTS } from '@/lib/services/analytics';
import { lastingCherryStorage, trackCherryOnce } from '@/lib/services/cherry-funnel-analytics';
import type { CherryCompletedView } from './after-pay';

/** Counts the subscription-started screen once per charge on this device, however often the return link is reopened. */
export function CherryCompletedViewed({ view }: { view: CherryCompletedView }) {
    const { key, properties } = view;
    useEffect(() => {
        trackCherryOnce(CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED, key, properties, lastingCherryStorage());
    }, [key, properties]);
    return null;
}
