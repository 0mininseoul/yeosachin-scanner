const dotted = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
const numbers = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23' });
const weekday = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', weekday: 'short' });

/** 2026.11.30 in Korea time, as the mutual report and its notice write the date. */
export function cherryDottedDate(value: string): string {
    return dotted.format(new Date(value)).replaceAll('-', '.');
}

/** 12월 2일(수) 오전 9시. Written out by hand because runtimes disagree on 오전/오후 versus AM/PM. */
export function cherryCheckTime(value: string): string {
    const part = Object.fromEntries(numbers.formatToParts(new Date(value)).map(item => [item.type, item.value]));
    const hour = Number(part.hour) % 24;
    return `${part.month}월 ${part.day}일(${weekday.format(new Date(value))}) ${hour < 12 ? '오전' : '오후'} ${hour % 12 === 0 ? 12 : hour % 12}시`;
}

/** Before the first list is stored the first daily check is expected the next Korean day at the check hour. */
export function cherryFirstCheckEstimate(nowMs: number, checkHourKst: number): string {
    const korea = new Date(nowMs + 9 * 3_600_000);
    return new Date(Date.UTC(korea.getUTCFullYear(), korea.getUTCMonth(), korea.getUTCDate() + 1, checkHourKst - 9)).toISOString();
}
