'use client';

import { useEffect, useState } from 'react';
import { errorMessage, overviewSchema, requestJson, type ConsoleOverview } from './console-data';
import { ErrorNotice } from './console-ui';
import { OverviewKpis, OverviewTrends } from './overview-metrics';

export function CherryOverviewView() {
    const [overview, setOverview] = useState<ConsoleOverview | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        void requestJson('/api/admin/overview?product=cherry', overviewSchema, { signal: controller.signal })
            .then(data => {
                if (!controller.signal.aborted) {
                    setOverview(data);
                    setError(null);
                }
            }).catch(caught => {
                if (!controller.signal.aborted) setError(errorMessage(caught));
            });
        const timer = setTimeout(() => setRefresh(value => value + 1), 60_000);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [refresh]);

    return <div className="ac-stack">
        <ErrorNotice message={error} onRetry={() => setRefresh(value => value + 1)} />
        <OverviewKpis overview={overview} cherry />
        <OverviewTrends overview={overview} overviewError={error} cherry />
    </div>;
}
