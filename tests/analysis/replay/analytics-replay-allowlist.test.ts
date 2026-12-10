import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { maskFn } from '../../../node_modules/@amplitude/session-replay-browser/lib/cjs/helpers';
import { isReplayAllowedPath, replayFieldDisposition } from '../../../lib/services/analytics-replay-allowlist';

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (html: string) => { window: { document: Document } };
};

describe('Replay allowlist', () => {
    it('serves the cherry landing without legacy namchin URLs', () => {
        const html = readFileSync('public/cherry/landing.html', 'utf8');
        expect(html).not.toMatch(/(?:href|src|action)=["'][^"']*\/namchin(?:\/|["'])/);
        // Since the 12/1 open the landing's one form is the ID check that opens the start page.
        expect(html).toContain('action="/cherry/start"');
    });
    it('masks every field a visitor types into on the cherry landing', () => {
        const html = readFileSync('public/cherry/landing.html', 'utf8');
        const document = new JSDOM(html).window.document;
        const mask = maskFn('text', { defaultMaskLevel: 'light', maskSelector: ['[data-amp-mask]'] });
        const fields = [...document.querySelectorAll<HTMLElement>('input, textarea')];
        // The Instagram ID the visitor checks is the one field; it must never show in a replay.
        expect(document.querySelector('#check-id')).not.toBeNull();
        expect(fields.length).toBeGreaterThan(0);
        for (const field of fields) {
            expect(mask('private.handle', field), field.id || field.outerHTML.slice(0, 60)).not.toContain('private');
        }
    });
    it('allows result/share content but rejects arbitrary and credential paths', () => {
        expect(isReplayAllowedPath('/cherry')).toBe(true);
        expect(isReplayAllowedPath('/cherry/private')).toBe(false);
        expect(isReplayAllowedPath('/result/123')).toBe(true);
        expect(isReplayAllowedPath('/share/token_123')).toBe(true);
        expect(isReplayAllowedPath('/result/123?token=secret')).toBe(false);
        expect(isReplayAllowedPath('/admin/debug')).toBe(false);
    });
    it('defaults new result descendants to blocked until explicitly marked', () => {
        expect(replayFieldDisposition({ isResultContent: true, hasAllowMarker: false, containsSensitiveInput: false })).toBe('block');
        expect(replayFieldDisposition({ isResultContent: true, hasAllowMarker: true, containsSensitiveInput: false })).toBe('allow');
        expect(replayFieldDisposition({ isResultContent: true, hasAllowMarker: true, containsSensitiveInput: true })).toBe('mask');
    });
});
