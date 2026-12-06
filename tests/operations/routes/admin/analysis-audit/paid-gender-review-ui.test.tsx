/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { GenderReviewActions, GenderReviewChoices, useGenderReview } from '@/app/admin/console/gender-review';

const requestId = '10000000-0000-4000-8000-000000000001';
const review = {
    editable: true, bundleVersion: 5, revision: 0, savedAt: null, decisions: [],
    editableCandidateIds: ['candidate:test'],
};

function Fixture({ auditVersion }: { auditVersion: number }) {
    const editor = useGenderReview(requestId);
    return <>
        <GenderReviewActions editor={editor} versionMatches={auditVersion === editor.review?.bundleVersion} />
        {editor.draft ? <GenderReviewChoices username="sample.user" value={editor.draft.get('candidate:test') ?? null}
            disabled={editor.saving} onChange={decision => editor.choose('candidate:test', decision)} />
            : <output>{editor.decisions.get('candidate:test')}</output>}
    </>;
}

afterEach(() => vi.unstubAllGlobals());

it('locks stale audit rows, saves a deliberate choice and disables edits while saving', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let resolveSave: (response: Response) => void = () => undefined;
    const queuedSave = new Promise<Response>(resolve => { resolveSave = resolve; });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(review)).mockReturnValueOnce(queuedSave);
    vi.stubGlobal('fetch', fetch);
    const host = document.createElement('div');
    const root = createRoot(host);
    const button = (label: string) => Array.from(host.querySelectorAll('button'))
        .find(element => element.textContent === label)!;

    try {
        await act(async () => root.render(<Fixture auditVersion={4} />));
        expect(button('수정').disabled).toBe(true);
        await act(async () => root.render(<Fixture auditVersion={5} />));
        await act(async () => button('수정').click());
        await act(async () => button('여성').click());
        expect(button('여성').getAttribute('aria-pressed')).toBe('true');
        await act(async () => button('완료').click());
        expect(button('불명').disabled).toBe(true);
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
            bundleVersion: 5, expectedRevision: 0, changes: [{ candidateId: 'candidate:test', decision: 'female' }],
        });
        await act(async () => resolveSave(Response.json({
            ...review, revision: 1, savedAt: '2026-12-05T14:10:00+09:00',
            decisions: [{ candidateId: 'candidate:test', decision: 'female' }],
        })));
        expect(host.querySelector('output')?.textContent).toBe('female');
        expect(button('수정').disabled).toBe(false);
    } finally {
        await act(async () => root.unmount());
    }
});
