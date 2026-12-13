'use client';

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { giftClock, giftClockFine } from './gift-coupon';
import './gift-modal.css';

/** How the box comes out: drop and bounce, shake, then the lid flies off and the coupon rises. */
type Phase = 'wait' | 'drop' | 'shake' | 'open' | 'final';
const PHASE_CLASS: Record<Phase, string> = { wait: '', drop: ' is-dropping', shake: ' is-shaking', open: ' is-open', final: ' is-open is-final' };
const CONFETTI_COLORS = ['#ff9dab', '#ffd9dd', '#e0344b', '#fff0ee', '#f7c66b', '#c01836'];

type Piece = { key: number; cherry: boolean; style: CSSProperties };

const GiftIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="3.5" y="9" width="17" height="11.5" rx="2" /><path d="M2.5 9h19" /><path d="M12 7v13.5" />
    <path d="M12 7c-1.6-3.6-6-3.9-5.6-1.2C6.7 7.2 9.5 7 12 7Zm0 0c1.6-3.6 6-3.9 5.6-1.2C17.3 7.2 14.5 7 12 7Z" />
</svg>;
const Glint = () => <span className="chg-glint"><svg viewBox="0 0 16 16"><path d="M8 0c.6 4.2 2.4 6.6 8 8-5.6 1.4-7.4 3.8-8 8-.6-4.2-2.4-6.6-8-8 5.6-1.4 7.4-3.8 8-8Z" /></svg></span>;

/** Pieces thrown up from the mouth of the box, over the whole screen. */
function confettiFrom(box: DOMRect): Piece[] {
    const x = box.left + box.width / 2;
    const y = box.top + 20;
    return Array.from({ length: 46 }, (_, key) => {
        const angle = (-90 + (Math.random() - 0.5) * 150) * Math.PI / 180;
        const power = 120 + Math.random() * 190;
        const round = Math.random() < 0.3;
        return {
            key, cherry: key % 9 === 0, style: {
                '--x': `${x}px`, '--y': `${y}px`,
                '--tx': `${Math.cos(angle) * power}px`, '--ty': `${Math.sin(angle) * power}px`,
                '--rot': `${(Math.random() - 0.5) * 720}deg`, '--d': `${Math.random() * 120}ms`,
                '--w': `${round ? 8 : 6 + Math.random() * 5}px`, '--h': `${round ? 8 : 10 + Math.random() * 8}px`,
                '--r': round ? '50%' : '2px', '--c': CONFETTI_COLORS[key % CONFETTI_COLORS.length],
            } as CSSProperties,
        };
    });
}

/**
 * The gift box between the account result and the plan card (owner, 2026-12-13): once per browser
 * (gift-coupon.ts). Its button, Escape too, opens the card, and the clock flies up into the card's top bar
 * (`[data-gift-bar]`). A tap on the box skips to the open box; with reduced motion it opens that way.
 */
export function CherryGiftModal({ percent, endsAt, onClaim, onClosed }: {
    /** The best discount, "최대 35%". */
    percent: number;
    endsAt: number;
    /** Opens the plan card underneath; the modal stays to fly its clock there. */
    onClaim: () => void;
    /** The flight is over: unmount the modal. */
    onClosed: () => void;
}) {
    const titleId = useId();
    const [phase, setPhase] = useState<Phase>('wait');
    const [shownPercent, setShownPercent] = useState(0);
    const [pieces, setPieces] = useState<Piece[]>([]);
    const [leaving, setLeaving] = useState(false);
    const card = useRef<HTMLElement>(null);
    const box = useRef<HTMLDivElement>(null);
    const pill = useRef<HTMLParagraphElement>(null);
    const flyer = useRef<HTMLDivElement>(null);
    const clocks = useRef<(HTMLElement | null)[]>([]);
    const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
    const claimed = useRef(false);

    const burst = useCallback(() => {
        if (box.current) setPieces(confettiFrom(box.current.getBoundingClientRect()));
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

    // The coupon's clock, down to the millisecond (owner, 2026-12-13), about 30 times a second. The digits are
    // written straight into the pill and the flying copy, so the box and its confetti do not re-render. Reduced
    // motion moves it once a second, without milliseconds.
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
        // React puts the card on the page before the next frame; the bar is hidden before it is ever painted.
        requestAnimationFrame(() => {
            const bar = document.querySelector<HTMLElement>('[data-gift-bar]');
            const plane = flyer.current;
            const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
            if (!bar || !plane || !from || calm || typeof plane.animate !== 'function') return onClosed();
            const to = bar.getBoundingClientRect();
            bar.style.visibility = 'hidden';
            plane.hidden = false;
            const flight = plane.animate([
                { left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`, borderRadius: '999px', background: '#3b0d19' },
                { left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px`, borderRadius: '0px', background: '#c01836' },
            ], { duration: 620, easing: 'cubic-bezier(0.65, 0, 0.25, 1)', fill: 'forwards' });
            let landed = false;
            const land = () => {
                if (landed) return;
                landed = true;
                bar.style.visibility = '';
                bar.animate?.([{ filter: 'brightness(1.7)' }, { filter: 'none' }], { duration: 900, easing: 'cubic-bezier(0.2, 0.75, 0.2, 1)' });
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

    return <div className={`chg${PHASE_CLASS[phase]}${leaving ? ' is-leaving' : ''}`}>
        <div className="chg-scrim" />
        <section ref={card} className="chg-card" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
            <div className="chg-stage" onClick={skip} aria-hidden="true">
                <p className="chg-hello">체리가 선물을 보냈어요</p>
                <div className="chg-rays" />
                <div className="chg-bloom" />
                <Glint /><Glint /><Glint /><Glint />
                <div className="chg-ticket">
                    <strong><small className="chg-max">최대</small><span>{shownPercent}</span><small>%</small></strong>
                    <i className="chg-ticket-cut" />
                    <span className="chg-ticket-bottom">15분 한정 특별 할인</span>
                </div>
                <div className="chg-shadow" />
                <div className="chg-box" ref={box}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img className="chg-mascot" src="/cherry/assets/cherry-character.webp" width={96} height={96} alt="" />
                    <div className="chg-body" />
                    <div className="chg-lid"><span className="chg-bow"><i /><i /><b /></span></div>
                </div>
            </div>
            <div className="chg-copy">
                <p className="chg-eyebrow"><GiftIcon />체리 얼리버드 구독 특별 혜택</p>
                <h2 id={titleId}><em>최대 {percent}%</em> 할인 쿠폰이<br />도착했어요</h2>
                <p className="chg-timer" ref={pill} role="timer" aria-live="off"><i aria-hidden="true" />혜택 종료까지 <b ref={clock => { clocks.current[0] = clock; }}>15:00.000</b></p>
                <button type="button" className="chg-cta" onClick={claim}>할인 쿠폰 받기</button>
            </div>
        </section>
        <div className="chg-confetti" aria-hidden="true">
            {pieces.map(piece => <i key={piece.key} className={piece.cherry ? 'is-cherry' : undefined} style={piece.style} />)}
        </div>
        <div className="chg-fly" ref={flyer} hidden aria-hidden="true"><span>혜택 종료까지</span><b ref={clock => { clocks.current[1] = clock; }}>15:00.000</b></div>
    </div>;
}
