'use client';

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { BrandMark, Eyebrow, PrimaryButton } from '@/components/case-ui';
import { EARLYBIRD_GIFT_WINDOW_MS } from '@/components/earlybird-gift';
import { giftClock, giftClockFine } from '@/lib/gift-coupon';
import './earlybird-gift.css';

/** How the box comes out: drop and bounce, shake, then the lid flies off and the coupon rises out of the sights. */
type Phase = 'wait' | 'drop' | 'shake' | 'open' | 'final';
const PHASE_CLASS: Record<Phase, string> = { wait: '', drop: ' is-dropping', shake: ' is-shaking', open: ' is-open', final: ' is-open is-final' };
const SHARD_COLORS = ['#e4132a', '#ff3444', '#ece6db', '#ff9aa0', '#e0a32e', '#f3efea'];

type Shard = { key: number; style: CSSProperties };

const Spark = () => <span className="egm-spark"><svg viewBox="0 0 16 16"><path d="M8 0c.6 4.2 2.4 6.6 8 8-5.6 1.4-7.4 3.8-8 8-.6-4.2-2.4-6.6-8-8 5.6-1.4 7.4-3.8 8-8Z" /></svg></span>;

/** Sharp shards thrown up from the mouth of the box, over the whole screen. */
function shardsFrom(box: DOMRect): Shard[] {
    const x = box.left + box.width / 2;
    const y = box.top + 16;
    return Array.from({ length: 42 }, (_, key) => {
        const angle = (-90 + (Math.random() - 0.5) * 150) * Math.PI / 180;
        const power = 120 + Math.random() * 190;
        const sliver = Math.random() < 0.35;
        return {
            key, style: {
                '--x': `${x}px`, '--y': `${y}px`,
                '--tx': `${Math.cos(angle) * power}px`, '--ty': `${Math.sin(angle) * power}px`,
                '--rot': `${(Math.random() - 0.5) * 720}deg`, '--d': `${Math.random() * 120}ms`,
                '--w': `${sliver ? 3 : 6 + Math.random() * 4}px`, '--h': `${sliver ? 14 + Math.random() * 6 : 6 + Math.random() * 6}px`,
                '--c': SHARD_COLORS[key % SHARD_COLORS.length],
            } as CSSProperties,
        };
    });
}

/**
 * The gift box between the B-lite result and the plan screen (owner, 2026-12-13): once per browser
 * (components/earlybird-gift.tsx). Its button, Escape too, opens the plans, and the clock flies up into the plan
 * screen's top bar (`[data-gift-bar]`). A tap on the box skips to the open box; with reduced motion it opens that way.
 */
export function EarlybirdGiftModal({ percent, endsAt, onClaim, onClosed }: {
    /** The best discount, "최대 69%". */
    percent: number;
    endsAt: number;
    /** Opens the plans underneath; the modal stays to fly its clock there. */
    onClaim: () => void;
    /** The flight is over: unmount the modal. */
    onClosed: () => void;
}) {
    const titleId = useId();
    const [phase, setPhase] = useState<Phase>('wait');
    const [shownPercent, setShownPercent] = useState(0);
    const [shards, setShards] = useState<Shard[]>([]);
    const [leaving, setLeaving] = useState(false);
    const card = useRef<HTMLElement>(null);
    const box = useRef<HTMLDivElement>(null);
    const pill = useRef<HTMLParagraphElement>(null);
    const flyer = useRef<HTMLDivElement>(null);
    const clocks = useRef<(HTMLElement | null)[]>([]);
    const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
    const claimed = useRef(false);
    const minutes = Math.round(EARLYBIRD_GIFT_WINDOW_MS / 60_000);
    const fullClock = giftClockFine(EARLYBIRD_GIFT_WINDOW_MS);

    const burst = useCallback(() => {
        if (box.current) setShards(shardsFrom(box.current.getBoundingClientRect()));
    }, []);

    const countUp = useCallback(() => {
        const started = performance.now();
        const step = (at: number) => {
            const progress = Math.min(1, (at - started) / 650);
            setShownPercent(Math.round(percent * (1 - Math.pow(1 - progress, 3))));
            if (progress < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }, [percent]);

    // The show: drop, shake, open. Reduced motion opens the box at once.
    useEffect(() => {
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        const later = (ms: number, run: () => void) => timers.current.push(setTimeout(run, ms));
        if (calm) {
            later(0, () => {
                setPhase('final');
                setShownPercent(percent);
            });
        } else {
            later(260, () => setPhase('drop'));
            later(1180, () => setPhase('shake'));
            later(1880, () => {
                setPhase('open');
                burst();
                later(260, countUp);
            });
        }
        const pending = timers.current;
        return () => pending.splice(0).forEach(clearTimeout);
    }, [burst, countUp, percent]);

    // The coupon's clock down to the millisecond, about 30 times a second, written straight into the pill and the
    // flying copy so the box and its shards do not re-render. Reduced motion moves it once a second.
    useEffect(() => {
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        let frame = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let drawn = 0;
        const tick = () => {
            const now = Date.now();
            if (calm || now - drawn >= 33) {
                drawn = now;
                const text = calm ? giftClock(endsAt - now) : giftClockFine(endsAt - now);
                clocks.current.forEach(clock => { if (clock) clock.textContent = text; });
            }
            if (calm) timer = setTimeout(tick, ((endsAt - now) % 1000) + 5);
            else frame = requestAnimationFrame(tick);
        };
        tick();
        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
        };
    }, [endsAt]);

    // The page under the modal stays put, and the dialog takes the focus.
    useEffect(() => {
        const root = document.documentElement;
        const before = root.style.overflow;
        root.style.overflow = 'hidden';
        card.current?.focus({ preventScroll: true });
        return () => { root.style.overflow = before; };
    }, []);

    /** Straight to the open box, from a tap on it before it opened. */
    function skip() {
        if (phase === 'open' || phase === 'final') return;
        timers.current.splice(0).forEach(clearTimeout);
        setPhase('final');
        setShownPercent(percent);
        burst();
    }

    const claim = useCallback(() => {
        if (claimed.current) return;
        claimed.current = true;
        timers.current.splice(0).forEach(clearTimeout);
        const from = pill.current?.getBoundingClientRect();
        setLeaving(true);
        onClaim();
        // React puts the plans on the page before the next frame; the bar is hidden before it is ever painted. The
        // bar sticks under the top bar, so where it lands does not hang on the page's scroll.
        requestAnimationFrame(() => {
            const bar = document.querySelector<HTMLElement>('[data-gift-bar]');
            const plane = flyer.current;
            const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
            if (!bar || !plane || !from || calm || typeof plane.animate !== 'function') return onClosed();
            const to = bar.getBoundingClientRect();
            bar.style.visibility = 'hidden';
            plane.hidden = false;
            const flight = plane.animate([
                { left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`, backgroundColor: '#2a0d10' },
                { left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px`, backgroundColor: '#4a1418' },
            ], { duration: 620, easing: 'cubic-bezier(0.65, 0, 0.25, 1)', fill: 'forwards' });
            let landed = false;
            const land = () => {
                if (landed) return;
                landed = true;
                bar.style.visibility = '';
                bar.animate?.([{ filter: 'brightness(1.8)' }, { filter: 'none' }], { duration: 900, easing: 'cubic-bezier(0.2, 0.75, 0.2, 1)' });
                onClosed();
            };
            flight.finished.then(land, land);
            // A hidden tab may hold the animation: land anyway.
            setTimeout(land, 1200);
        });
    }, [onClaim, onClosed]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') claim(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [claim]);

    return <div className={`egm${PHASE_CLASS[phase]}${leaving ? ' is-leaving' : ''}`}>
        <div className="egm-scrim" />
        <section ref={card} className="egm-card" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
            <span className="egm-corner egm-corner--tl" /><span className="egm-corner egm-corner--tr" />
            <span className="egm-corner egm-corner--bl" /><span className="egm-corner egm-corner--br" />
            <div className="egm-stage" onClick={skip} aria-hidden="true">
                <div className="egm-sights"><i /><i /><i /><b /></div>
                <div className="egm-glow" />
                <Spark /><Spark /><Spark /><Spark />
                <div className="egm-ticket">
                    <strong><small className="egm-max">최대</small><span>{shownPercent}</span><small>%</small></strong>
                    <i className="egm-ticket-cut" />
                    <span className="egm-ticket-bottom">{minutes}분 한정 특별 할인</span>
                </div>
                <div className="egm-floor" />
                <div className="egm-box" ref={box}>
                    <div className="egm-body"><span className="egm-mark"><BrandMark size={28} /></span></div>
                    <div className="egm-lid"><span className="egm-knot" /></div>
                </div>
            </div>
            <div className="egm-copy">
                <div><Eyebrow className="egm-eyebrow">얼리버드 판독 특별 혜택</Eyebrow></div>
                <h2 id={titleId}><em>최대 {percent}%</em> 할인 쿠폰이<br />도착했어요</h2>
                <p className="egm-timer" ref={pill} role="timer" aria-live="off"><i aria-hidden="true" />혜택 종료까지 <b className="num" ref={clock => { clocks.current[0] = clock; }}>{fullClock}</b></p>
                <div className="egm-cta"><PrimaryButton size="lg" onClick={claim}>할인 쿠폰 받기</PrimaryButton></div>
            </div>
        </section>
        <div className="egm-shards" aria-hidden="true">
            {shards.map(shard => <i key={shard.key} style={shard.style} />)}
        </div>
        <div className="egm-fly" ref={flyer} hidden aria-hidden="true"><span>혜택 종료까지</span><b className="num" ref={clock => { clocks.current[1] = clock; }}>{fullClock}</b></div>
    </div>;
}
