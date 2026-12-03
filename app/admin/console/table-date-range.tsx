'use client';

export function setKstDateRange(params: URLSearchParams, from: string, to: string) {
    const start = new Date(`${from}T00:00:00+09:00`);
    const end = new Date(`${to}T00:00:00+09:00`);
    if (Number.isFinite(start.getTime())) params.set('from', start.toISOString());
    if (Number.isFinite(end.getTime())) {
        end.setUTCDate(end.getUTCDate() + 1);
        params.set('to', end.toISOString());
    }
}

export function dateRangeLabel(from: string, to: string) {
    if (from && to) return `${from} ~ ${to}`;
    return from ? `${from}부터` : `${to}까지`;
}

export function TableDateRange({ basis, from, to, onChange }: {
    basis: string;
    from: string;
    to: string;
    onChange: (from: string, to: string) => void;
}) {
    return <>
        <label className="ac-field">{basis} 시작일
            <input type="date" value={from} max={to || undefined} onChange={event => onChange(event.target.value, to)} />
        </label>
        <label className="ac-field">{basis} 종료일
            <input type="date" value={to} min={from || undefined} onChange={event => onChange(from, event.target.value)} />
        </label>
        {(from || to) && <button type="button" className="ac-btn ac-btn--sm" onClick={() => onChange('', '')}>기간 초기화</button>}
    </>;
}
