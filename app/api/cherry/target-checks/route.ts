import { after } from 'next/server';
import { cherrySalesOpenFor } from '@/lib/services/cherry/checkout';
import { cherryBrowserCookie, cherryBrowserId } from '@/lib/services/cherry/browser-id';
import { cherryIpHash } from '@/lib/services/cherry/ip-hash';
import { recordTargetCheckBrowser, recordTargetCheckEntry, requestTargetCheck } from '@/lib/services/cherry/target-checks';
import { targetRequestSchema } from '@/lib/services/cherry/contracts';
import { normalizeTargetUsername } from '@/lib/services/cherry/instagram';
import { cherryJson, cherryUser, readCherryMutation } from '@/lib/services/cherry/session';
import { kickCherryWorker } from '@/lib/services/cherry/worker-kick';
import { CHERRY_ATTRIBUTION_COOKIE, decodeCherryAttribution } from '@/public/cherry/attribution.mjs';
import { CHERRY_ENTRY_COOKIE, cherryEntryTags, classifyCherryEntry, decodeCherryEntry } from '@/public/cherry/entry-source.mjs';

/**
 * Where the visitor came from, from the landing's cookies and the browser itself; only a short key and detail are
 * kept. Null when it cannot be read, so the lookup goes on without it.
 */
function entryOf(request: Request) {
    try {
        const cookies = new Map((request.headers.get('cookie') ?? '').split(';').map(part => {
            const [name, ...rest] = part.trim().split('=');
            return [name, rest.join('=')] as const;
        }));
        const entry = decodeCherryEntry(cookies.get(CHERRY_ENTRY_COOKIE));
        return {
            ...classifyCherryEntry({
                entry, userAgent: request.headers.get('user-agent'),
                attribution: decodeCherryAttribution(cookies.get(CHERRY_ATTRIBUTION_COOKIE)),
            }),
            // The visit's own utm tags, ad arm and referrer host, shown beside the channel in the console.
            tags: cherryEntryTags(entry),
        };
    } catch {
        return null;
    }
}

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request);
    if (!mutation.ok) return mutation.response;
    const parsed = targetRequestSchema.safeParse(mutation.body);
    const username = parsed.success ? normalizeTargetUsername(parsed.data.username) : null;
    if (!username) return cherryJson({ code: 'INVALID_USERNAME' }, 400);
    try {
        const user = await cherryUser();
        // Lookups spend free credit shared with the analyzer, so a closed shop makes none.
        if (!await cherrySalesOpenFor(user?.id ?? null)) return cherryJson({ code: 'SALES_CLOSED' }, 403);
        const result = await requestTargetCheck(username, user?.id ?? null, cherryIpHash(request));
        if (result === 'limited') return cherryJson({ code: 'LIMITED' }, 429);
        // The same browser's lookups count as one person in the console; a first lookup gives the browser its ID.
        const browser = cherryBrowserId(request.headers.get('cookie'));
        if (result.created) {
            // Read from the request now; the bookkeeping write waits until the answer has gone out.
            const entry = entryOf(request);
            if (entry) after(() => recordTargetCheckEntry(result.id, entry));
            after(() => recordTargetCheckBrowser(result.id, browser.id));
            after(() => kickCherryWorker({ kind: 'target_check', id: result.id }));
        }
        const response = cherryJson({ id: result.id });
        if (browser.isNew) response.headers.append('Set-Cookie', cherryBrowserCookie(browser.id));
        return response;
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
