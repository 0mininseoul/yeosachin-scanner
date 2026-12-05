import { createRequire } from 'node:module';
import { GoogleGenAI } from '@google/genai';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    reopenVertexDispatchForFallback,
    trackVertexFallbackSend,
    VertexDispatchWindow,
    vertexDispatchFetch,
} from '@/lib/services/ai/vertex-dispatch-window';

const requireNode = createRequire(import.meta.url);
const commonJS: typeof import('@google/genai') = requireNode('@google/genai');

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe.each([
    { name: 'ESM', SDK: GoogleGenAI },
    { name: 'CommonJS', SDK: commonJS.GoogleGenAI },
])('$name Vertex HTTP dispatch boundary', ({ SDK }) => {
    function client(authorize: () => void, attempts?: number) {
        const authClient = new OAuth2Client();
        vi.spyOn(authClient, 'getRequestHeaders').mockImplementation(async () => {
            authorize();
            return new Headers();
        });
        const options = {
            vertexai: true, project: 'fixture', location: 'global',
            googleAuthOptions: { authClient }, fetch: vertexDispatchFetch,
            httpOptions: { baseUrl: 'https://fixture.invalid', retryOptions: attempts ? { attempts } : undefined },
        };
        return new SDK(options);
    }

    it('blocks the first send when authentication outlives the window', async () => {
        const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error('unexpected model send'));
        vi.stubGlobal('fetch', transport);
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const window = new VertexDispatchWindow(1000);
        const authorize = vi.fn(() => { now += 1001; });
        const ai = client(authorize);
        await expect(window.run(() => ai.models.generateContent({
            model: 'gemini-fixture', contents: 'fixture',
        }))).rejects.toThrow('VERTEX_DISPATCH_WINDOW_EXPIRED');
        expect(authorize).toHaveBeenCalledOnce();
        expect(transport).not.toHaveBeenCalled();
        expect(window.rejectedBeforeSend).toBe(true);
    });

    it('sends once even when the SDK retries an HTTP 503', async () => {
        const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 503 }));
        vi.stubGlobal('fetch', transport);
        const window = new VertexDispatchWindow(30_000);
        const ai = client(() => undefined, 2);
        await expect(window.run(() => ai.models.generateContent({
            model: 'gemini-fixture', contents: 'fixture',
        }))).rejects.toThrow('VERTEX_ATTEMPT_ALREADY_SENT');
        expect(transport).toHaveBeenCalledOnce();
        expect(window.rejectedBeforeSend).toBe(false);
    });
});

describe('provider fallback sends', () => {
    it('opens at most two more sends after an HTTP failure and keeps the attempt sent', async () => {
        const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 403 }));
        vi.stubGlobal('fetch', transport);
        const window = new VertexDispatchWindow(30_000);
        await window.run(async () => {
            expect(reopenVertexDispatchForFallback()).toBe(false);
            await vertexDispatchFetch('https://fixture.invalid/first');
            await expect(vertexDispatchFetch('https://fixture.invalid/again')).rejects.toThrow('VERTEX_ATTEMPT_ALREADY_SENT');
            expect(reopenVertexDispatchForFallback()).toBe(true);
            // An open send that no provider used stays open.
            expect(reopenVertexDispatchForFallback()).toBe(true);
            await vertexDispatchFetch('https://fixture.invalid/second');
            expect(reopenVertexDispatchForFallback()).toBe(true);
            await vertexDispatchFetch('https://fixture.invalid/third');
            expect(reopenVertexDispatchForFallback()).toBe(false);
            await expect(vertexDispatchFetch('https://fixture.invalid/fourth')).rejects.toThrow('VERTEX_ATTEMPT_ALREADY_SENT');
        });
        expect(transport).toHaveBeenCalledTimes(3);
        expect(window.hasSent).toBe(true);
        expect(window.rejectedBeforeSend).toBe(false);
    });

    it('does not reopen after the window deadline', async () => {
        vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })));
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const window = new VertexDispatchWindow(1000);
        await window.run(async () => {
            await vertexDispatchFetch('https://fixture.invalid/first');
            now += 1001;
            expect(reopenVertexDispatchForFallback()).toBe(false);
        });
        expect(window.rejectedBeforeSend).toBe(false);
    });

    it('allows a fallback outside an audited attempt', () => {
        expect(reopenVertexDispatchForFallback()).toBe(true);
    });

    it('marks a tracked fallback only once its request is handed to the network', async () => {
        const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429 }));
        vi.stubGlobal('fetch', transport);
        const window = new VertexDispatchWindow(30_000);
        await window.run(async () => {
            await vertexDispatchFetch('https://fixture.invalid/first');
            const closed = { reachedNetwork: false };
            expect(reopenVertexDispatchForFallback()).toBe(true);
            await expect(trackVertexFallbackSend(closed, () => vertexDispatchFetch('https://fixture.invalid/aborted', {
                signal: AbortSignal.abort(),
            }))).rejects.toThrow('VERTEX_FALLBACK_WINDOW_CLOSED');
            expect(closed.reachedNetwork).toBe(false);
            const sent = { reachedNetwork: false };
            expect(reopenVertexDispatchForFallback()).toBe(true);
            await trackVertexFallbackSend(sent, () => vertexDispatchFetch('https://fixture.invalid/second'));
            expect(sent.reachedNetwork).toBe(true);
        });
        expect(transport).toHaveBeenCalledTimes(2);
    });
});
