'use client';

import { useEffect, useMemo, useState } from 'react';
import { genderReviewSchema, type GenderReview, type GenderReviewDecision } from '@/lib/contracts/admin-gender-review';
import { ConsoleRequestError, errorMessage, requestJson } from './console-data';
import { Segmented } from './console-ui';

const OPTIONS = [
    { value: 'male', label: '남성' },
    { value: 'female', label: '여성' },
    { value: 'unknown', label: '불명' },
] as const;

type ReviewState = { requestId: string; data: GenderReview };

export function useGenderReview(requestId: string | null) {
    const [current, setCurrent] = useState<ReviewState | null>(null);
    const [draft, setDraft] = useState<Map<string, GenderReviewDecision> | null>(null);
    const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const [reload, setReload] = useState(0);
    const review = current && current.requestId === requestId ? current.data : null;
    const endpoint = '/api/admin/order-audit/' + encodeURIComponent(requestId ?? '') + '/gender-review';

    useEffect(() => {
        if (!requestId) return;
        const controller = new AbortController();
        requestJson(endpoint, genderReviewSchema, { signal: controller.signal })
            .then(data => {
                if (!controller.signal.aborted) setCurrent({ requestId, data });
            })
            .catch(error => {
                if (!controller.signal.aborted) setFeedback({ error: true, message: errorMessage(error) });
            });
        return () => controller.abort();
    }, [endpoint, reload, requestId]);

    const editableCandidates = useMemo(() => new Set(review?.editableCandidateIds), [review]);
    const decisions = useMemo(() => new Map(review?.decisions.map(row => [row.candidateId, row.decision])), [review]);

    function begin() {
        if (!review?.editable) return;
        setFeedback(null);
        setDraft(new Map());
    }

    function choose(candidateId: string, decision: GenderReviewDecision) {
        setDraft(previous => previous ? new Map(previous).set(candidateId, decision) : previous);
    }

    function cancel() {
        setDraft(null);
        setFeedback(null);
        setReload(value => value + 1);
    }

    async function finish() {
        if (saving || !requestId || !draft || !review?.editable || review.bundleVersion === null) return;
        if (draft.size === 0) {
            setDraft(null);
            return;
        }
        setSaving(true);
        setFeedback(null);
        try {
            const data = await requestJson(endpoint, genderReviewSchema, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    bundleVersion: review.bundleVersion,
                    expectedRevision: review.revision,
                    changes: [...draft].map(([candidateId, decision]) => ({ candidateId, decision })),
                }),
            });
            setCurrent({ requestId, data });
            setDraft(null);
            setFeedback({ error: false, message: '최종 성별 판정을 저장했어요.' });
        } catch (error) {
            setFeedback({
                error: true,
                message: error instanceof ConsoleRequestError && error.status === 409
                    ? '주문 상태나 판정이 변경됐어요. 취소한 뒤 최신 목록에서 다시 확인해 주세요.'
                    : errorMessage(error, '판정을 저장하지 못했습니다.'),
            });
        } finally {
            setSaving(false);
        }
    }

    return { review, draft, decisions, editableCandidates, feedback, saving, begin, choose, cancel, finish };
}

export type GenderReviewEditor = ReturnType<typeof useGenderReview>;

export function GenderReviewActions({ editor, versionMatches }: { editor: GenderReviewEditor; versionMatches: boolean }) {
    if (!editor.review?.editable) return null;
    return editor.draft ? <>
        <button type="button" className="ac-btn ac-btn--sm" disabled={editor.saving} onClick={editor.cancel}>취소</button>
        <button type="button" className="ac-btn ac-btn--sm ac-btn--primary" disabled={editor.saving || !versionMatches}
            onClick={() => void editor.finish()}>{editor.saving ? '저장 중…' : '완료'}</button>
    </> : <button type="button" className="ac-btn ac-btn--sm" disabled={!versionMatches} onClick={editor.begin}>수정</button>;
}

export function GenderReviewChoices({ username, value, onChange, disabled }: {
    username: string;
    value: GenderReviewDecision | null;
    disabled: boolean;
    onChange: (decision: GenderReviewDecision) => void;
}) {
    return <Segmented label={`@${username} 최종 성별 판정`} value={value ?? ''}
        options={OPTIONS} disabled={disabled} onChange={choice => { if (choice) onChange(choice); }} />;
}
