'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentProps, type PointerEvent } from 'react';
import { TrendChart } from './trend-chart';

const ANALYZER_CHARTS = ['visitors', 'signups', 'payers', 'preflight', 'revenue', 'cost'] as const;
const CHERRY_CHARTS = ['visitors', 'payers', 'cost'] as const;

type ChartId = typeof ANALYZER_CHARTS[number];
export type OverviewCharts = Record<ChartId, ComponentProps<typeof TrendChart>>;

const keyboardMove: Partial<Record<string, number>> = {
    ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1,
};

function subscribeToStorage(onChange: () => void) {
    window.addEventListener('storage', onChange);
    return () => window.removeEventListener('storage', onChange);
}

function readStorage(key: string) {
    try {
        return window.localStorage.getItem(key);
    } catch {
        return null;
    }
}

function chartOrder(saved: string | null, defaults: readonly ChartId[]): ChartId[] {
    if (!saved) return [...defaults];
    try {
        const entries: unknown = JSON.parse(saved);
        if (!Array.isArray(entries)) return [...defaults];
        const ids = entries.filter((id): id is ChartId => defaults.includes(id));
        return [...new Set([...ids, ...defaults])];
    } catch {
        return [...defaults];
    }
}

type ActiveDrag = {
    id: ChartId;
    pointerId: number;
    startX: number;
    startY: number;
    started: boolean;
    x: number;
    y: number;
    scrollFrame: number | null;
};

function scrollStep(y: number) {
    const edge = 56;
    if (y < edge) return -12;
    if (y >= window.innerHeight - edge) return 12;
    return 0;
}

export function OverviewChartGrid({ charts, cherry }: { charts: OverviewCharts; cherry: boolean }) {
    const storageKey = `admin-overview-chart-order:${cherry ? 'cherry' : 'analyzer'}`;
    const defaults = cherry ? CHERRY_CHARTS : ANALYZER_CHARTS;
    const savedOrder = useSyncExternalStore(subscribeToStorage, () => readStorage(storageKey), () => null);
    const [currentOrder, setCurrentOrder] = useState<ChartId[] | null>(null);
    const order = currentOrder ?? chartOrder(savedOrder, defaults);
    const [dragState, setDragState] = useState<{ source: ChartId; target: ChartId | null } | null>(null);
    const [announcement, setAnnouncement] = useState('');
    const grid = useRef<HTMLDivElement>(null);
    const activeDrag = useRef<ActiveDrag | null>(null);
    const instructions = useId();

    useEffect(() => () => {
        const frame = activeDrag.current?.scrollFrame;
        if (frame != null) window.cancelAnimationFrame(frame);
        activeDrag.current = null;
    }, []);

    function moveChart(id: ChartId, targetIndex: number) {
        const sourceIndex = order.indexOf(id);
        if (sourceIndex === targetIndex || targetIndex < 0 || targetIndex >= order.length) return;
        const next = [...order];
        next.splice(sourceIndex, 1);
        next.splice(targetIndex, 0, id);
        setCurrentOrder(next);
        setAnnouncement(`${charts[id].title} 차트를 ${targetIndex + 1}번째로 이동했습니다.`);
        try {
            window.localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
            // The chart order stays usable for this visit when browser storage is unavailable.
        }
    }

    function chartAt(x: number, y: number) {
        const card = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-overview-chart]');
        if (!card || !grid.current?.contains(card)) return null;
        return order.find(id => id === card.dataset.overviewChart) ?? null;
    }

    function beginDrag(event: PointerEvent<HTMLButtonElement>, id: ChartId) {
        if (!event.isPrimary || event.button !== 0 || activeDrag.current) return;
        activeDrag.current = {
            id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, started: false,
            x: event.clientX, y: event.clientY, scrollFrame: null,
        };
        event.currentTarget.setPointerCapture?.(event.pointerId);
    }

    function updateTarget(drag: ActiveDrag) {
        const target = chartAt(drag.x, drag.y);
        setDragState(previous => previous?.source === drag.id && previous.target === target ? previous : { source: drag.id, target });
    }

    function scrollWhileDragging(drag: ActiveDrag) {
        if (drag.scrollFrame !== null || !scrollStep(drag.y)) return;
        drag.scrollFrame = window.requestAnimationFrame(() => {
            drag.scrollFrame = null;
            if (activeDrag.current !== drag || !scrollStep(drag.y)) return;
            const previousScroll = window.scrollY;
            window.scrollBy(0, scrollStep(drag.y));
            if (window.scrollY === previousScroll) return;
            updateTarget(drag);
            scrollWhileDragging(drag);
        });
    }

    function dragOver(event: PointerEvent<HTMLButtonElement>) {
        const drag = activeDrag.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (!drag.started && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
        drag.started = true;
        drag.x = event.clientX;
        drag.y = event.clientY;
        updateTarget(drag);
        scrollWhileDragging(drag);
    }

    function cancelDrag(pointerId: number) {
        const drag = activeDrag.current;
        if (!drag || drag.pointerId !== pointerId) return;
        activeDrag.current = null;
        if (drag.scrollFrame !== null) window.cancelAnimationFrame(drag.scrollFrame);
        setDragState(null);
    }

    function finishDrag(event: PointerEvent<HTMLButtonElement>) {
        const drag = activeDrag.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const target = drag.started ? chartAt(event.clientX, event.clientY) : null;
        cancelDrag(event.pointerId);
        if (target) moveChart(drag.id, order.indexOf(target));
    }

    return <>
        <p id={instructions} className="ac-sr">손잡이를 다른 차트로 드래그하거나 방향키로 위치를 이동하세요.</p>
        <div className="ac-charts" ref={grid}>
            {order.map((id, index) => <TrendChart key={id} {...charts[id]}
                reorder={{
                    id,
                    state: dragState?.source === id ? 'moving' : dragState?.target === id ? 'target' : undefined,
                    handle: <button type="button" className="ac-chart-handle"
                        aria-label={`${charts[id].title} 위치 이동`}
                        aria-describedby={instructions}
                        title="드래그하여 차트 위치 이동"
                        onPointerDown={event => beginDrag(event, id)}
                        onPointerMove={dragOver}
                        onPointerUp={finishDrag}
                        onPointerCancel={event => cancelDrag(event.pointerId)}
                        onLostPointerCapture={event => cancelDrag(event.pointerId)}
                        onKeyDown={event => {
                            const offset = keyboardMove[event.key];
                            if (offset === undefined) return;
                            event.preventDefault();
                            moveChart(id, index + offset);
                            const button = event.currentTarget;
                            window.requestAnimationFrame(() => button.focus());
                        }}
                    >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                            <circle cx="6" cy="4" r="1.2" /><circle cx="10" cy="4" r="1.2" />
                            <circle cx="6" cy="8" r="1.2" /><circle cx="10" cy="8" r="1.2" />
                            <circle cx="6" cy="12" r="1.2" /><circle cx="10" cy="12" r="1.2" />
                        </svg>
                    </button>,
                }}
            />)}
        </div>
        <p className="ac-sr" role="status">{announcement}</p>
    </>;
}
