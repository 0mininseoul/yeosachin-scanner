import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cherryDomainResponse } from '@/lib/services/cherry/public-domain';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/cherry/ip-hash', () => ({ cherryIpHash: () => 'hash' }));
vi.mock('@/lib/services/cherry/target-reports', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/services/cherry/target-reports')>(), submitCherryTargetReport: submit,
}));

describe('Cherry report host routing', () => {
    const routing = (hostname: string, pathname: string, method = 'GET') =>
        cherryDomainResponse(new NextRequest(`https://${hostname}${pathname}`, { method, headers: { host: hostname } }));

    it('serves the report screen at cherry.yeosachin.com/report and accepts only its form post', () => {
        const page = routing('cherry.yeosachin.com', '/report');
        expect(new URL(page?.headers.get('x-middleware-rewrite') ?? 'https://x.invalid/').pathname).toBe('/cherry/report');
        expect(routing('cherry.yeosachin.com', '/api/cherry/target-reports', 'POST')?.headers.get('x-middleware-next')).toBe('1');
        expect(routing('cherry.yeosachin.com', '/api/cherry/target-reports')?.status).toBe(404);
        expect(routing('cherry.yeosachin.com', '/report', 'POST')?.status).toBe(404);
        expect(routing('cherry.yeosachin.com', '/rep%6frt')?.status).toBe(404);
    });

    // The footer links on Cherry-host screens are relative; Cherry's own legal documents live on the main host.
    it.each(['/cherry/terms', '/cherry/privacy'])('sends %s on the Cherry host to the main host', (pathname) => {
        const response = routing('cherry.yeosachin.com', pathname);
        expect(response?.status).toBe(308);
        expect(response?.headers.get('location')).toBe(`https://yeosachin.com${pathname}`);
        expect(routing('cherry.yeosachin.com', `${pathname}/other`)?.status).toBe(404);
        expect(routing('yeosachin.com', pathname)).toBeUndefined();
    });
});

describe('Cherry report intake', () => {
    beforeEach(() => submit.mockReset().mockResolvedValue('accepted'));
    const body = JSON.stringify({ username: '@target_user', contact: '010-1234-5678', relation: 'self', body: '' });

    // On the Cherry host the handler's own URL is the internal listener, as for reservations.
    it.each([
        ['cherry.yeosachin.com', 'https://cherry.yeosachin.com', 200],
        ['cherry.yeosachin.com', 'https://external.example', 403],
        ['yeosachin.com', 'https://cherry.yeosachin.com', 403],
    ])('checks the browser origin for %s with %s before accepting a report', async (host, origin, status) => {
        const { POST } = await import('@/app/api/cherry/target-reports/route');
        const response = await POST(new Request('http://localhost:3148/api/cherry/target-reports', {
            method: 'POST', headers: { host, origin, 'content-type': 'application/json' }, body,
        }));
        expect(response.status).toBe(status);
        expect(submit).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    });

    it('accepts a report from the main domain screen', async () => {
        const { POST } = await import('@/app/api/cherry/target-reports/route');
        const response = await POST(new Request('https://yeosachin.com/api/cherry/target-reports', {
            method: 'POST', headers: { host: 'yeosachin.com', origin: 'https://yeosachin.com', 'content-type': 'application/json' }, body,
        }));
        expect(await response.json()).toEqual({ outcome: 'accepted' });
    });
});
