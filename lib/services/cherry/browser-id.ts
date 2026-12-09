import { randomUUID } from 'node:crypto';

/** A random ID per browser, so the console can count ID lookups per person; it carries nothing about the visitor. */
export const CHERRY_BROWSER_COOKIE = 'cherry_bid';
const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The ID in one cookie value, or null when it is missing or unreadable. */
export function readCherryBrowserId(value: string | null | undefined): string | null {
    const id = (value ?? '').trim().toLowerCase();
    return UUID.test(id) ? id : null;
}

/** The browser's ID from its cookie header, or a new one when it has none or an unreadable one. */
export function cherryBrowserId(cookieHeader: string | null): { id: string; isNew: boolean } {
    for (const part of (cookieHeader ?? '').split(';')) {
        const [name, ...rest] = part.trim().split('=');
        const id = name === CHERRY_BROWSER_COOKIE ? readCherryBrowserId(rest.join('=')) : null;
        if (id) return { id, isNew: false };
    }
    return { id: randomUUID(), isNew: true };
}

/** The Set-Cookie line that keeps the ID for a year; scripts on the page cannot read it. */
export function cherryBrowserCookie(id: string): string {
    return `${CHERRY_BROWSER_COOKIE}=${id}; Max-Age=${MAX_AGE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
