import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { cherryDomainResponse } from '@/lib/services/cherry/public-domain';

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
});
