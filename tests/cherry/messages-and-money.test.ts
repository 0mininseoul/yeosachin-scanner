import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CherryReportView } from '@/components/cherry/report-view';
import { verifiedGender } from '@/lib/services/cherry/ai-summary';
import { cherryEventGender } from '@/lib/services/cherry/event-gender';
import { CHERRY_REPORT_DETAIL_LIMIT, cherryReportDetailBatch, cherryReportImageSources } from '@/lib/services/cherry/reports';
import { decryptBillingKey, encryptBillingKey } from '@/lib/services/cherry/billing';
import { CHERRY_REPORT_POST_IMAGES, cherryImageKey, isCherryImageKey } from '@/lib/services/cherry/images';
import {
    alertCherryBaselineDelays, alertCherryManualNotices, CHERRY_BASELINE_DELAY_MS, type CherryDelayAlertStore, type CherryManualAlertStore,
} from '@/lib/services/cherry/manual-notices';
import { cherryLinkMetadata, cherryNoticeArm } from '@/lib/services/cherry/link-preview';
import {
    buildCherryMessage, CHERRY_ALIMTALK_BUTTON_URL, CHERRY_ALIMTALK_BUTTONS, CHERRY_ALIMTALK_EMPHASIS, CHERRY_ALIMTALK_TEMPLATE_TEXT, cherryAlimtalkPath,
    cherryAlimtalkVariableNames, cherryNoticeText, checkCherryAlimtalkReceipts, composeCherryNotice, deliverCherryMessage, fillCherryAlimtalk,
    type CherryAlimtalkTemplate, type CherryDeliveryDeps, type CherryMessage, type CherryReceiptStore,
} from '@/lib/services/cherry/notifications';
import type { CherryEventRow, CherrySubscription } from '@/lib/services/cherry/store';
import {
    fetchSolapiDelivery, localKoreanNumber, readSolapiConfig, sendSolapi, solapiDeliveryState, SolapiRejectedError, SolapiUnknownError,
} from '@/lib/services/cherry/solapi';
import { cancelTossPayment, chargeTossBillingKey, findTossPayment, TossRejectedError, TossUnknownError } from '@/lib/services/cherry/toss';

const solapi = { apiKey: 'key', apiSecret: 'secret', sender: '0212345678', channelId: 'pf', templates: { new_mutual: 'tpl' } };
const message = buildCherryMessage('new_mutual', 'target', { count: 5 }, { reportId: 'r1', accounts: ['a', 'b', 'c', 'd'] });
const input = { id: 'n1', phone: '+821012345678', email: 'me@example.com', message };
const deps = (overrides: Partial<CherryDeliveryDeps>): CherryDeliveryDeps => ({
    solapi, email: { apiKey: 'k', from: 'cherry@example.com' }, sendSolapi: vi.fn(async () => ({ groupId: 'G' })),
    sendEmail: vi.fn(async () => 'email-id'), ...overrides,
});
const json = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('cherry notices', () => {
    it('lists at most three accounts and links to the report', () => {
        expect(message.text).toContain('새 맞팔 5명');
        expect(message.alimtalk?.variables.accounts).toBe('@a\n@b\n@c\n외 2명');
        expect(message.link).toBe('https://yeosachin.com/cherry/reports/r1');
        expect(message.text).not.toContain('http');
        const possible = buildCherryMessage('new_mutual', 'target', { count: 1, confirmed: 0 }, { reportId: 'r2', accounts: ['a'] });
        expect(possible.text).toBe('[체리] 신청하신 맞팔 알림이에요.\n등록하신 @target 계정에서 새 맞팔 1명을 확인했어요.\n\n새 맞팔 계정 아이디:\n@a\n\n※ 이 메시지는 고객님이 신청하신 맞팔 알림으로, 등록하신 계정에 새 맞팔이 확인될 때마다 발송돼요.');
    });

    it('sends the mutual report as one page with its date and public and private counts', () => {
        const report = buildCherryMessage('baseline_ready', 'maru.onair_', { mutuals: 318 }, {
            reportId: null, accounts: [], subscriptionId: 's1', counts: { public: 251, private: 67 }, checkedAt: '2026-11-30T00:12:00Z',
        });
        expect(report.text).toContain('@maru.onair_님의 맞팔 계정 리포트 (2026.11.30)');
        expect(report.text).toContain('현재 맞팔 318명을 저장했어요.');
        expect(report.text).toContain('공개 251명 · 비공개 67명');
        expect(report.text).toContain('내일부터 매일 새 맞팔을 확인해요.');
        expect(report.link).toBe('https://yeosachin.com/cherry/reports/s1');
        expect(report.alimtalk).toEqual({ template: 'baseline_ready', variables: {
            name: '@maru.onair_', target: '@maru.onair_', date: '2026.11.30', count: '318', public: '251', private: '67', path: 'cherry/reports/s1',
        } });
        const welcome = buildCherryMessage('welcome', 'maru.onair_', {}, { reportId: null, accounts: [] });
        expect(welcome.text).toBe('[체리] 체리 구독이 시작됐어요. @maru.onair_의 새 맞팔이 생기면 바로 알려드려요.');
        expect(welcome.link).toBe('https://yeosachin.com/cherry/home');
    });

    it('words each link for the landing the member came through, without touching the ad arm', async () => {
        const ex = buildCherryMessage('welcome', 'maru.onair_', {}, { reportId: null, accounts: [], arm: 'ex' });
        expect(ex.link).toBe('https://yeosachin.com/cherry/home?a=ex');
        expect(ex.alimtalk?.variables.path).toBe('cherry/home?a=ex');
        expect(buildCherryMessage('new_mutual', 't', { count: 1 }, { reportId: 'r1', accounts: ['a'], arm: 'crush' }).link)
            .toBe('https://yeosachin.com/cherry/reports/r1?a=crush');
        expect(buildCherryMessage('baseline_ready', 't', {}, { reportId: null, accounts: [], subscriptionId: 's1', arm: 'bf' }).link)
            .toBe('https://yeosachin.com/cherry/reports/s1');
        // The start screen's record first, then the subscription's ad arm, then 남친.
        expect(cherryNoticeArm({ page: 'ex', variant: 'crush' })).toBe('ex');
        expect(cherryNoticeArm({ page: null, variant: 'crush' })).toBe('crush');
        expect(cherryNoticeArm({ page: 'v', variant: null })).toBe('bf');
        // The opened page's tab and preview follow `?a=`; anything else stays 남친, and the report card names no one.
        expect(cherryLinkMetadata('home', { a: 'ex' })).toMatchObject({ title: '체리 · 전남친 맞팔 알리미',
            openGraph: { title: '체리 · 전남친 맞팔 알리미', images: [{ url: '/cherry/og-ex-regular.jpg' }] } });
        expect(cherryLinkMetadata('home', { a: ['crush'] })).toMatchObject({ title: '체리 · 남친 맞팔 알리미',
            openGraph: { images: [{ url: '/cherry/og-home.jpg' }] } });
        expect(cherryLinkMetadata('report', { a: 'crush' })).toMatchObject({ title: '체리 · 짝남 맞팔 알리미',
            openGraph: { title: '새 맞팔 리포트 · 체리', images: [{ url: '/cherry/og-report.jpg' }] } });

        const subscription = { id: 's1', user_id: 'u1', target_username: 't', target_instagram_id: '1', variant: 'crush',
            recipient_phone: '+821012345678', recipient_email: null, last_checked_at: null, baseline_at: null } as unknown as CherrySubscription;
        const store = {
            loadSubscription: async () => subscription, loadAccounts: async () => [], loadMutualCounts: async () => ({ public: 0, private: 0 }),
            isSuspended: async () => false,
        };
        const row = { subscription_id: 's1', kind: 'welcome' as const, report_id: null, payload: {} };
        const linkOf = async (extra: object) => {
            const composed = await composeCherryNotice(row, { ...store, ...extra });
            return composed.outcome === 'ready' ? composed.message.link : null;
        };
        expect(await linkOf({ loadMemberPage: async () => 'ex' })).toBe('https://yeosachin.com/cherry/home?a=ex');
        // An unread or missing record keeps the ad arm, and never holds the notice back.
        expect(await linkOf({ loadMemberPage: async () => { throw new Error('no column'); } })).toBe('https://yeosachin.com/cherry/home?a=crush');
        expect(await linkOf({})).toBe('https://yeosachin.com/cherry/home?a=crush');
    });

    it('writes each notice as its registered Alimtalk template, with the link after the origin as the button path', () => {
        const none = { reportId: null, accounts: [] };
        const cases: [CherryMessage, CherryAlimtalkTemplate][] = [
            [buildCherryMessage('welcome', 'maru', {}, { ...none, arm: 'ex' }), 'welcome'],
            [buildCherryMessage('baseline_ready', 'maru', {}, {
                ...none, subscriptionId: 's1', counts: { public: 1234, private: 67 }, checkedAt: '2026-11-30T16:00:00Z', arm: 'crush',
            }), 'baseline_ready'],
            [buildCherryMessage('new_mutual', 'maru', { count: 1500 }, { reportId: 'r1', accounts: ['a', 'b', 'c'] }), 'new_mutual'],
            [buildCherryMessage('new_mutual', 'maru', { count: 1 }, { reportId: 'r1', accounts: ['a'] }), 'new_mutual'],
            [buildCherryMessage('baseline_delayed', 'maru', {}, none), 'baseline_delayed'],
            [buildCherryMessage('target_unavailable', 'maru', { code: 'private', refundKrw: 12345 }, none), 'target_unavailable'],
            [buildCherryMessage('target_unavailable', 'maru', { code: 'blocked', refundKrw: 0 }, none), 'target_unavailable_norefund'],
            [buildCherryMessage('target_unavailable', 'maru', { code: 'gone' }, none), 'target_unavailable_norefund'],
            [buildCherryMessage('refund_done', 'maru', { refundKrw: 3900 }, none), 'refund_done'],
            [buildCherryMessage('renewal_due', 'maru', { periodEnd: '2026-12-31T05:00:00Z' }, none), 'renewal_due'],
            [buildCherryMessage('subscription_lapsed', 'maru', {}, none), 'subscription_lapsed'],
            [buildCherryMessage('payment_failed', 'maru', {}, none), 'payment_failed'],
            [buildCherryMessage('price_change', 'maru', { periodEnd: '2026-12-31T05:00:00Z', priceKrw: 9900 }, none), 'price_change'],
        ];
        for (const [notice, template] of cases) {
            expect(notice.alimtalk?.template).toBe(template);
            const variables = notice.alimtalk?.variables ?? {};
            expect(Object.keys(variables)).toEqual([...cherryAlimtalkVariableNames(template), 'path']);
            expect(fillCherryAlimtalk(CHERRY_ALIMTALK_TEMPLATE_TEXT[template], variables)).toBe(notice.text);
            expect(fillCherryAlimtalk(CHERRY_ALIMTALK_BUTTON_URL, variables)).toBe(notice.link);
        }
        // Every template with a sender is covered; the two waitlist notices have none yet.
        expect(new Set(cases.map(([, template]) => template))).toEqual(new Set(Object.keys(CHERRY_ALIMTALK_TEMPLATE_TEXT)
            .filter(template => template !== 'private_ready' && template !== 'limit_raised')));
        // Numbers and dates read the same in the text and the variables; the arm stays on the path.
        const texts = cases.map(([notice]) => notice.text);
        expect(texts[1]).toBe('[체리] 신청하신 @maru님의 맞팔 계정 리포트 (2026.12.01)\n\n현재 맞팔 1,301명을 저장했어요.\n공개 1,234명 · 비공개 67명\n내일부터 매일 새 맞팔을 확인해요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.');
        expect(cases[1][0].alimtalk?.variables).toMatchObject({ count: '1,301', public: '1,234', path: 'cherry/reports/s1?a=crush' });
        expect(texts[2]).toBe('[체리] 신청하신 맞팔 알림이에요.\n등록하신 @maru 계정에서 새 맞팔 1,500명을 확인했어요.\n\n새 맞팔 계정 아이디:\n@a\n@b\n@c\n외 1,497명\n\n※ 이 메시지는 고객님이 신청하신 맞팔 알림으로, 등록하신 계정에 새 맞팔이 확인될 때마다 발송돼요.');
        expect(texts[5]).toBe('[체리] @maru 계정이 비공개로 전환되어 이용을 중지했어요. 다음 결제는 청구되지 않아요.\n남은 기간 요금 12,345원을 환불해 드려요.');
        expect(texts[6]).toBe('[체리] @maru 계정이 확인 중단 대상이 되어 이용을 중지했어요. 다음 결제는 청구되지 않아요.');
        expect(texts[9]).toBe('[체리] 이용 중인 체리 이용권이 12월 31일에 끝나요.');
        expect(cases[0][0].alimtalk?.variables.path).toBe('cherry/home?a=ex');
    });

    it("puts the target's display name in the report title, and the ID when there is no usable name", () => {
        const title = (targetName: string | null | undefined) => {
            const notice = buildCherryMessage('baseline_ready', 'maru', {}, {
                reportId: null, accounts: [], subscriptionId: 's1', counts: { public: 1, private: 0 }, checkedAt: '2026-11-30T00:12:00Z', targetName,
            });
            return fillCherryAlimtalk(CHERRY_ALIMTALK_EMPHASIS.baseline_ready?.title ?? '', notice.alimtalk?.variables ?? {});
        };
        expect(title(' 김\n마루 ')).toBe('김 마루님의 맞팔 리포트');
        for (const none of [null, undefined, '  ', '가'.repeat(41)]) expect(title(none)).toBe('@maru님의 맞팔 리포트');
        expect(title('가'.repeat(40)).length).toBeLessThanOrEqual(50);
    });

    it('sends a text message when the text cannot match its template or the link leaves the site', () => {
        const report = (context: object) => buildCherryMessage('baseline_ready', 'maru', { mutuals: 3 }, {
            reportId: null, accounts: [], subscriptionId: 's1', ...context,
        });
        const noDate = report({ counts: { public: 2, private: 1 } });
        expect(noDate.text).toBe('[체리] 신청하신 @maru님의 맞팔 계정 리포트\n\n현재 맞팔 3명을 저장했어요.\n공개 2명 · 비공개 1명\n내일부터 매일 새 맞팔을 확인해요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.');
        expect(noDate.alimtalk).toBeNull();
        const noSplit = report({ checkedAt: '2026-11-30T00:12:00Z' });
        expect(noSplit.text).toBe('[체리] 신청하신 @maru님의 맞팔 계정 리포트 (2026.11.30)\n\n현재 맞팔 3명을 저장했어요.\n내일부터 매일 새 맞팔을 확인해요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.');
        expect(noSplit.alimtalk).toBeNull();
        const unlisted = buildCherryMessage('new_mutual', 'maru', { count: 2 }, { reportId: 'r1', accounts: [] });
        expect(unlisted.text).toBe('[체리] 신청하신 맞팔 알림이에요.\n등록하신 @maru 계정에서 새 맞팔 2명을 확인했어요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 알림으로, 등록하신 계정에 새 맞팔이 확인될 때마다 발송돼요.');
        expect(unlisted.alimtalk).toBeNull();
        expect(buildCherryMessage('renewal_due', 'maru', {}, { reportId: null, accounts: [] }).alimtalk).toBeNull();
        expect(cherryAlimtalkPath('https://yeosachin.com/cherry/reports/r1?a=crush')).toBe('cherry/reports/r1?a=crush');
        for (const link of ['https://yeosachin.com', 'https://yeosachin.com/', 'https://yeosachin.com.evil.example/x', 'http://yeosachin.com/x',
            'https://evil.example/https://yeosachin.com/x', 'https://yeosachin.com//evil.example', null]) {
            expect(cherryAlimtalkPath(link)).toBeNull();
        }
    });

    it('sends the template the message names with no substitute text, and leaves a text off its template to the operator', async () => {
        const send = vi.fn<CherryDeliveryDeps['sendSolapi']>(async () => ({ groupId: 'G' }));
        const config = { ...solapi, templates: { target_unavailable: 'tpl-refund', target_unavailable_norefund: 'tpl-none', baseline_ready: 'tpl-report' } };
        const stop = buildCherryMessage('target_unavailable', 'maru', { code: 'private', refundKrw: 0 }, { reportId: null, accounts: [] });
        expect(await deliverCherryMessage({ ...input, message: stop }, deps({ solapi: config, sendSolapi: send })))
            .toEqual({ status: 'sent', channel: 'alimtalk', messageId: 'G' });
        expect(send.mock.calls[0][1]).toEqual({ to: input.phone, subject: stop.subject, text: stop.text, kakao: {
            templateId: 'tpl-none', variables: { target: '@maru', reason: '비공개로 전환되어', path: 'cherry/home' },
        } });
        // A text off its template's shape is never sent as a text by the worker (owner, 2026-12-10): the operator texts it.
        const noDate = buildCherryMessage('baseline_ready', 'maru', {}, { reportId: null, accounts: [], subscriptionId: 's1', counts: { public: 1, private: 0 } });
        expect(await deliverCherryMessage({ ...input, message: noDate }, deps({ solapi: config, sendSolapi: send })))
            .toEqual({ status: 'manual', code: 'text_only' });
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('lists the same templates, buttons, variables and keys in the registration doc', () => {
        const doc = readFileSync(new URL('../../docs/operations/cherry-alimtalk-templates.ko.md', import.meta.url), 'utf8');
        const sections = doc.split(/^### /m).slice(1).map(section => section.split(/^## /m)[0]);
        const documented = sections.map(section => {
            const key = /^`(\w+)`/.exec(section)?.[1] as CherryAlimtalkTemplate;
            const button = /^- 버튼\(웹 링크\): "([^"]+)" → `([^`]+)`$/m.exec(section);
            return {
                key, emphasis: /^- 강조표기: 보조문구 "([^"]+)" \/ 제목 "([^"]+)"$/m.exec(section)?.slice(1), text: /```text\n([\s\S]*?)\n```/.exec(section)?.[1], button: button?.[1], url: button?.[2],
                variables: Array.from(/^- 변수: (.*)$/m.exec(section)?.[1].matchAll(/#\{(\w+)\}/g) ?? [], match => match[1]),
            };
        });
        expect(documented.map(entry => entry.key)).toEqual(Object.keys(CHERRY_ALIMTALK_TEMPLATE_TEXT));
        for (const entry of documented) {
            expect(entry).toEqual({
                key: entry.key, emphasis: CHERRY_ALIMTALK_EMPHASIS[entry.key] && [CHERRY_ALIMTALK_EMPHASIS[entry.key]?.subtitle, CHERRY_ALIMTALK_EMPHASIS[entry.key]?.title],
                text: CHERRY_ALIMTALK_TEMPLATE_TEXT[entry.key], button: CHERRY_ALIMTALK_BUTTONS[entry.key],
                url: 'https://yeosachin.com/#{path}', variables: [...cherryAlimtalkVariableNames(entry.key), 'path'],
            });
        }
        expect(CHERRY_ALIMTALK_BUTTON_URL).toBe('https://yeosachin.com/#{path}');
        const env = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(doc)?.[1] ?? '{}') as Record<string, string>;
        expect(Object.keys(env)).toEqual(Object.keys(CHERRY_ALIMTALK_TEMPLATE_TEXT));
    });

    it('hands a refused Alimtalk to the operator, never as a text or e-mail, and stops on an unknown outcome', async () => {
        const refused = deps({ sendSolapi: vi.fn().mockRejectedValueOnce(new SolapiRejectedError('3059')) });
        expect(await deliverCherryMessage(input, refused)).toEqual({ status: 'manual', code: 'kakao_3059' });
        expect(refused.sendSolapi).toHaveBeenCalledTimes(1);
        expect(refused.sendEmail).not.toHaveBeenCalled();
        const unknown = deps({ sendSolapi: vi.fn().mockRejectedValue(new SolapiUnknownError()) });
        expect(await deliverCherryMessage(input, unknown)).toMatchObject({ status: 'unconfirmed', channel: 'alimtalk' });
        expect(unknown.sendEmail).not.toHaveBeenCalled();
        // No Alimtalk set up on the worker: the operator texts it.
        const unset = deps({ solapi: { ...solapi, templates: {} } });
        expect(await deliverCherryMessage(input, unset)).toEqual({ status: 'manual', code: 'alimtalk_unset' });
        expect(unset.sendSolapi).not.toHaveBeenCalled();
        expect(await deliverCherryMessage(input, deps({ solapi: null }))).toEqual({ status: 'manual', code: 'alimtalk_unset' });
        // Email only for a member without a phone.
        expect(await deliverCherryMessage({ ...input, phone: null }, deps({}))).toMatchObject({ status: 'sent', channel: 'email' });
        expect(await deliverCherryMessage({ ...input, phone: null }, deps({ email: null }))).toEqual({ status: 'failed', code: 'no_channel' });
    });

    it('puts the link in the operator\'s text and the e-mail', async () => {
        expect(cherryNoticeText(message)).toBe(`${message.text}\n\n${message.link}`);
        const sendEmail = vi.fn(async () => 'email-id');
        await deliverCherryMessage({ ...input, phone: null }, deps({ solapi: null, sendEmail }));
        expect((sendEmail.mock.calls[0] as unknown as [unknown, { text: string }])[1].text).toBe(`${message.text}\n\n${message.link}`);
    });

    it('reads what became of a sent Alimtalk, and gives an undelivered one back to the operator', async () => {
        expect(solapiDeliveryState({ statusCode: '4000' })).toEqual({ state: 'delivered' });
        for (const code of ['2000', '3000', null, undefined]) expect(solapiDeliveryState({ statusCode: code })).toMatchObject({ state: 'pending' });
        expect(solapiDeliveryState({ statusCode: '3104' })).toEqual({ state: 'failed', code: '3104' });
        expect(solapiDeliveryState({ statusCode: '2230' })).toEqual({ state: 'failed', code: '2230' });
        // A fast group is read from its own path; the plain group path is the fallback.
        const request = vi.fn()
            .mockResolvedValueOnce(new Response('{}', { status: 404 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ messageList: { M4V1: { statusCode: '3104', status: 'COMPLETE' } } }), { status: 200 }));
        expect(await fetchSolapiDelivery(solapi, 'G4V1', request as never)).toEqual({ state: 'failed', code: '3104' });
        expect(request.mock.calls.map(call => (call as unknown as [string])[0])).toEqual([
            'https://api.solapi.com/messages/v4/groups/fast/G4V1/messages', 'https://api.solapi.com/messages/v4/groups/G4V1/messages']);
        expect(await fetchSolapiDelivery(solapi, 'G/../x', request as never)).toBeNull();
        expect(await fetchSolapiDelivery(solapi, 'G4V2', json(500, {}) as never)).toBeNull();
        expect(await fetchSolapiDelivery(solapi, 'G4V2', vi.fn(async () => new Response('<html>', { status: 200 })) as never)).toBeNull();
        // Refused credentials are not "pending": the step fails where it can be seen.
        await expect(fetchSolapiDelivery(solapi, 'G4V2', vi.fn(async () => new Response('denied', { status: 401 })) as never))
            .rejects.toBeInstanceOf(SolapiRejectedError);

        const states = {
            a: { state: 'delivered' }, b: { state: 'failed', code: '3107' }, c: { state: 'pending', code: '2000' }, d: null,
            e: { state: 'pending', code: '2000' }, f: null,
        } as const;
        const NOW = Date.parse('2026-12-11T03:00:00Z');
        const recent = new Date(NOW - 10 * 60_000).toISOString();
        const old = new Date(NOW - 3 * 3_600_000).toISOString();
        const receipts: CherryReceiptStore = {
            unchecked: vi.fn(async () => [
                { id: 'na', provider_message_id: 'a', sent_at: recent }, { id: 'nb', provider_message_id: 'b', sent_at: recent },
                { id: 'nc', provider_message_id: 'c', sent_at: recent }, { id: 'nd', provider_message_id: 'd', sent_at: recent },
                { id: 'ne', provider_message_id: 'e', sent_at: old }, { id: 'nf', provider_message_id: 'f', sent_at: old }]),
            delivered: vi.fn(async () => undefined), undelivered: vi.fn(async () => undefined), unsettled: vi.fn(async () => undefined),
        };
        const fetchDelivery = vi.fn(async (_config: unknown, group: string) => states[group as keyof typeof states]);
        expect(await checkCherryAlimtalkReceipts(20, Number.POSITIVE_INFINITY, deps({ fetchDelivery: fetchDelivery as never }), receipts, NOW))
            .toEqual({ delivered: 1, undelivered: 1, unsettled: 2 });
        expect(receipts.unchecked).toHaveBeenCalledWith(NOW, 20);
        expect(receipts.delivered).toHaveBeenCalledWith(expect.objectContaining({ id: 'na', provider_message_id: 'a' }), expect.any(String));
        expect(receipts.undelivered).toHaveBeenCalledWith(expect.objectContaining({ id: 'nb' }), '3107', expect.any(String));
        // Pending or unreadable for two hours (2000 may be Solapi holding it for balance): to an operator, never dropped.
        expect(receipts.unsettled).toHaveBeenCalledWith(expect.objectContaining({ id: 'ne' }), 'kakao_pending_2000', expect.any(String));
        expect(receipts.unsettled).toHaveBeenCalledWith(expect.objectContaining({ id: 'nf' }), 'kakao_unknown', expect.any(String));
        expect(receipts.unsettled).toHaveBeenCalledTimes(2);
        // No room left in the tick: no lookup starts.
        const late = vi.fn();
        expect(await checkCherryAlimtalkReceipts(20, Date.now(), deps({ fetchDelivery: late as never }), receipts, NOW))
            .toEqual({ delivered: 0, undelivered: 0, unsettled: 0 });
        expect(late).not.toHaveBeenCalled();
        expect(await checkCherryAlimtalkReceipts(20, Number.POSITIVE_INFINITY, deps({ solapi: null, fetchDelivery: fetchDelivery as never }), receipts))
            .toEqual({ delivered: 0, undelivered: 0, unsettled: 0 });
    });

    it('sends up to 90 bytes as a short text without a subject', async () => {
        const request = json(200, { groupInfo: { groupId: 'G1', count: { total: 1, registeredFailed: 0 } }, failedMessageList: [] });
        const textOnly = { ...solapi, channelId: null };
        await sendSolapi(textOnly, { to: '01012345678', subject: 's', text: 'https://yeosachin.com/cherry/reports/r1' }, request as never);
        await sendSolapi(textOnly, { to: '01012345678', subject: 's', text: '가'.repeat(46) }, request as never);
        const bodies = request.mock.calls.map(call => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).messages[0]);
        expect(bodies[0]).toMatchObject({ type: 'SMS' });
        expect(bodies[0].subject).toBeUndefined();
        expect(bodies[1]).toMatchObject({ type: 'LMS', subject: 's' });
    });

    it('sends Alimtalk with no text substitute (대체발송 off), and reads refusals from the answer', async () => {
        const request = json(200, { groupInfo: { groupId: 'G1', count: { total: 1, registeredFailed: 0 } }, failedMessageList: [] });
        const kakao = { templateId: 'tpl', variables: { target: '@x', path: 'cherry/home' } };
        await expect(sendSolapi(solapi, { to: '+821012345678', subject: 's', text: 't', kakao }, request as never))
            .resolves.toEqual({ groupId: 'G1' });
        const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
        const body = JSON.parse(String(init.body)).messages[0];
        expect(url).toBe('https://api.solapi.com/messages/v4/send-many/fast');
        expect(body).toEqual({ to: '01012345678', from: '0212345678', text: 't', type: 'ATA', subject: 's',
            kakaoOptions: { pfId: 'pf', templateId: 'tpl', disableSms: true, variables: { '#{target}': '@x', '#{path}': 'cherry/home' } } });
        expect((init.headers as Record<string, string>).Authorization).toMatch(/^HMAC-SHA256 apiKey=key, date=.+, salt=.+, signature=[0-9a-f]{64}$/);
        await expect(sendSolapi(solapi, { to: '1', subject: 's', text: 't' }, json(400, { errorCode: 'ValidationError' }) as never)).rejects.toBeInstanceOf(SolapiRejectedError);
        await expect(sendSolapi(solapi, { to: '1', subject: 's', text: 't' }, json(200, {
            groupInfo: { groupId: 'G', count: { total: 1, registeredFailed: 1 } }, failedMessageList: [{ statusCode: '1062' }],
        }) as never)).rejects.toMatchObject({ code: '1062' });
        await expect(sendSolapi(solapi, { to: '1', subject: 's', text: 't' }, json(502, {}) as never)).rejects.toBeInstanceOf(SolapiUnknownError);
        expect(localKoreanNumber('+821012345678')).toBe('01012345678');
        expect(readSolapiConfig({ CHERRY_SOLAPI_API_KEY: 'a', CHERRY_SOLAPI_API_SECRET: 'b' })).toBeNull();
    });
});

describe('cherry late first list', () => {
    const store = (late: string[], told: string[] = []): CherryDelayAlertStore => ({
        late: vi.fn(async () => late), alerted: vi.fn(async () => told), record: vi.fn(async () => undefined),
    });

    it('tells the operator once for each subscription still preparing an hour after payment, with counts only', async () => {
        expect(CHERRY_BASELINE_DELAY_MS).toBe(3_600_000);
        const first = store(['s1', 's2'], ['s1']);
        const post = vi.fn(async () => true);
        expect(await alertCherryBaselineDelays(first, post, 5_000)).toBe(1);
        expect(first.late).toHaveBeenCalledWith(5_000);
        const line = (post.mock.calls[0] as unknown as [string])[0];
        expect(line).toContain('1건 생겼어요 (지금 늦어지는 구독 모두 2건)');
        expect(line).toContain('/admin0min?workspace=namchin&view=service');
        expect(line).not.toMatch(/010|@|s1|s2/);
        expect(first.record).toHaveBeenCalledWith(['s2']);
        // Already told about all of them, or none late: nothing is posted.
        const quiet = vi.fn();
        expect(await alertCherryBaselineDelays(store(['s1'], ['s1']), quiet)).toBe(0);
        expect(await alertCherryBaselineDelays(store([]), quiet)).toBe(0);
        expect(quiet).not.toHaveBeenCalled();
    });

    it('records nothing when Discord is not set up, and fails the step when Discord refuses', async () => {
        const unset = store(['s1']);
        expect(await alertCherryBaselineDelays(unset, vi.fn(async () => null))).toBe(0);
        expect(unset.record).not.toHaveBeenCalled();
        const refused = store(['s1']);
        await expect(alertCherryBaselineDelays(refused, vi.fn(async () => false))).rejects.toThrow('CHERRY_DELAY_ALERT_FAILED');
        expect(refused.record).not.toHaveBeenCalled();
    });
});

describe('cherry texts sent by hand', () => {
    const due = [{ id: 'n1', kind: 'new_mutual' as const }, { id: 'n2', kind: 'welcome' as const }];
    const store = (overrides: Partial<CherryManualAlertStore> = {}): CherryManualAlertStore => ({
        notificationsEnabled: async () => false, lastAlerted: async () => [],
        due: vi.fn(async () => due), recordAlert: vi.fn(async () => undefined), ...overrides,
    });

    it('tells the operator once for each notice that may go out now, with kinds and counts only', async () => {
        const alerts = store({ lastAlerted: async () => ['n0'] });
        const post = vi.fn(async () => true);
        expect(await alertCherryManualNotices(alerts, post, 1_000)).toBe(2);
        expect(alerts.due).toHaveBeenCalledWith(1_000, ['queued', 'manual']);
        const line = (post.mock.calls[0] as unknown as [string])[0];
        expect(line).toContain('2건 생겼어요 (새 맞팔 1 · 구독 시작 1)');
        expect(line).toContain('모두 2건');
        expect(line).toContain('/admin0min?workspace=namchin&view=service');
        expect(line).not.toMatch(/010|@|https:\/\/yeosachin\.com\/cherry\/reports/);
        expect(alerts.recordAlert).toHaveBeenCalledWith(['n1', 'n2'], 2);
        // The next minute leaves both out, and says nothing.
        const again = store({ lastAlerted: async () => ['n1', 'n2'] });
        const quiet = vi.fn();
        expect(await alertCherryManualNotices(again, quiet)).toBe(0);
        expect(quiet).not.toHaveBeenCalled();
        expect(again.recordAlert).not.toHaveBeenCalled();
    });

    it('forgets a notice that left the queue, so it is announced again if it comes back', async () => {
        const sent = store({ lastAlerted: async () => ['n1', 'n2'], due: vi.fn(async () => [due[1]]) });
        expect(await alertCherryManualNotices(sent, vi.fn())).toBe(0);
        expect(sent.recordAlert).toHaveBeenCalledWith(['n2'], 0);
        const back = store({ lastAlerted: async () => ['n2'] });
        const post = vi.fn(async () => true);
        expect(await alertCherryManualNotices(back, post)).toBe(1);
        expect((post.mock.calls[0] as unknown as [string])[0]).toContain('1건 생겼어요 (새 맞팔 1)');
    });

    it('counts only the texts the worker left while it sends Alimtalk, and retries when Discord refuses', async () => {
        const automatic = store({ notificationsEnabled: async () => true, due: vi.fn(async () => [due[0]]) });
        const post = vi.fn(async () => true);
        expect(await alertCherryManualNotices(automatic, post, 1_000)).toBe(1);
        expect(automatic.due).toHaveBeenCalledWith(1_000, ['manual']);
        const off = store();
        expect(await alertCherryManualNotices(off, vi.fn(async () => null))).toBe(0);
        expect(off.recordAlert).not.toHaveBeenCalled();
        const refused = store();
        await expect(alertCherryManualNotices(refused, vi.fn(async () => false))).rejects.toThrow();
        expect(refused.recordAlert).not.toHaveBeenCalled();
    });
});

describe('cherry billing', () => {
    const config = { secretKey: 'test_sk', clientKey: 'test_ck' };
    const payment = { paymentKey: 'pk', orderId: 'chr_1', status: 'DONE', totalAmount: 9900, approvedAt: '2026-12-01T00:00:00+09:00' };

    it('keeps the billing key unreadable without the secret and the same member', () => {
        const key = randomBytes(32);
        const stored = encryptBillingKey('billing-key', 'chr_a', key);
        expect(stored).not.toContain('billing-key');
        expect(decryptBillingKey(stored, 'chr_a', key)).toBe('billing-key');
        expect(() => decryptBillingKey(stored, 'chr_b', key)).toThrow();
        expect(() => decryptBillingKey(stored, 'chr_a', randomBytes(32))).toThrow();
    });

    it('binds each charge and refund to one idempotency key', async () => {
        const request = json(200, payment);
        await chargeTossBillingKey(config, { billingKey: 'b', customerKey: 'chr_a', amount: 9900, orderId: 'chr_1', orderName: 'o', email: null }, request as never);
        await cancelTossPayment(config, { paymentKey: 'pk', amount: 100, reason: 'r', refundId: 'rf' }, request as never);
        const headers = request.mock.calls.map(call => (call as unknown as [string, RequestInit])[1].headers as Record<string, string>);
        expect(headers.map(header => header['Idempotency-Key'])).toEqual(['charge-chr_1', 'refund-rf']);
        expect(headers[0].Authorization).toBe(`Basic ${Buffer.from('test_sk:').toString('base64')}`);
    });

    it('separates a decline from an unknown answer', async () => {
        const charge = (request: unknown) => chargeTossBillingKey(config, { billingKey: 'b', customerKey: 'c', amount: 1, orderId: 'o', orderName: 'n', email: null }, request as never);
        await expect(charge(json(403, { code: 'REJECT_CARD_PAYMENT' }))).rejects.toMatchObject({ code: 'REJECT_CARD_PAYMENT' });
        await expect(charge(json(409, { code: 'IDEMPOTENT_REQUEST_PROCESSING' }))).rejects.toBeInstanceOf(TossUnknownError);
        await expect(charge(json(500, {}))).rejects.toBeInstanceOf(TossUnknownError);
        await expect(charge(vi.fn().mockRejectedValue(new Error('timeout')))).rejects.toBeInstanceOf(TossUnknownError);
        expect(await findTossPayment(config, 'o', json(404, { code: 'NOT_FOUND_PAYMENT' }) as never)).toBeNull();
        await expect(findTossPayment(config, 'o', json(401, { code: 'UNAUTHORIZED_KEY' }) as never)).rejects.toBeInstanceOf(TossRejectedError);
    });
});

describe('cherry report safeguards', () => {
    it('shows a gender only when the account says so in its own words', () => {
        expect(verifiedGender('female', 'she/her', '안녕 she/her 입니다')).toBe('female');
        expect(verifiedGender('male', 'he/him', 'he/him')).toBe('male');
        expect(verifiedGender('female', '여자친구', '여자친구랑 여행')).toBe('unknown');
        expect(verifiedGender('female', 'she/her', '소개 없음')).toBe('unknown');
        expect(verifiedGender('male', 'she/her', 'she/her')).toBe('unknown');
        expect(verifiedGender('none', '', '')).toBe('unknown');
    });

    it('reads a display name that is a woman\'s given name as a woman when the account states nothing', () => {
        const event = (fullName: string | null, gender: 'female' | 'male' | 'unknown' | null = 'unknown') =>
            ({ full_name: fullName, summary: gender ? { gender } : null });
        expect(['민경', '김민경', '민경 🌷', '수진', '은경'].map(name => cherryEventGender(event(name)))).toEqual(Array(5).fill('female'));
        // Without a summary (private, AI skipped) the name still counts; a stated gender always wins.
        expect(cherryEventGender(event('민경', null))).toBe('female');
        expect(cherryEventGender(event('민경', 'male'))).toBe('male');
        // An account no summary read still has its bio: a man saying so is not made a woman by his name.
        expect(cherryEventGender({ ...event('민경', null), profile: { biography: '남자입니다 he/him' } })).toBe('male');
        expect(cherryEventGender({ ...event('민경', null), profile: { biography: '여자친구랑 여행' } })).toBe('female');
        expect(['지민', 'Minkyung', '민경22', null].map(name => cherryEventGender(event(name)))).toEqual(Array(4).fill('unknown'));
    });

    it('fills a report with every post first, then the rest of each carousel, up to the limit', () => {
        const post = (name: string, pictures: number) => ({ id: name, shortCode: name, caption: '', takenAt: null,
            imageUrl: `${name}0`, imageUrls: Array.from({ length: pictures }, (_, index) => `${name}${index}`) });
        const sources = cherryReportImageSources({ profilePicUrl: 'me', posts: [post('a', 3), post('b', 1), post('c', 0), post('d', 20)] });
        expect(sources.map(source => source.url)).toEqual(['me', 'a0', 'b0', 'd0', 'a1', 'a2', ...Array.from({ length: 7 }, (_, index) => `d${index + 1}`)]);
        expect(sources.filter(source => source.role === 'post')).toHaveLength(CHERRY_REPORT_POST_IMAGES);
        // Covers keep the slots they always had; the rest get their own.
        expect(sources.slice(0, 6).map(source => source.slot)).toEqual(['profile', 'post-0', 'post-1', 'post-3', 'post-0-1', 'post-0-2']);
        expect(new Set(sources.map(source => source.slot)).size).toBe(sources.length);
    });

    it('reads details for the first accounts of a detection only, and asks for the same ones when a round resumes', () => {
        const first = '2026-12-18T22:03:36.402177+00:00';
        const wave = (detectedAt: string, count: number) => Array.from({ length: count }, (_, index) => ({
            position: index, detected_at: detectedAt, detail_status: 'pending' as CherryEventRow['detail_status'] }));
        const positions = (rows: readonly { position: number }[]) => rows.map(row => row.position);
        const events = wave(first, 29);
        const firstTen = Array.from({ length: CHERRY_REPORT_DETAIL_LIMIT }, (_, index) => index);
        expect(positions(cherryReportDetailBatch(events).pending)).toEqual(firstTen);
        // The first round stopped after four accounts. The next one builds the other six, never the eleventh onward,
        // and still asks for all ten, so the paid run it reads again has exactly the rows it expects.
        events.slice(0, 4).forEach(event => { event.detail_status = 'done'; });
        const resumed = cherryReportDetailBatch([...events].reverse());
        expect(positions(resumed.pending)).toEqual([4, 5, 6, 7, 8, 9]);
        expect(positions(resumed.batch)).toEqual(firstTen);
        events.slice(4, 10).forEach(event => { event.detail_status = 'done'; });
        expect(cherryReportDetailBatch(events)).toEqual({ batch: [], pending: [] });
        // An operator's re-run adds a second detection numbered from 0: its own first ten get details.
        events.slice(10).forEach(event => { event.detail_status = 'skipped'; });
        const rerun = cherryReportDetailBatch([...events, ...wave('2026-12-19T01:00:00.000001+00:00', 12)]);
        expect(rerun.pending.map(event => [event.detected_at, event.position])).toEqual(
            firstTen.map(position => ['2026-12-19T01:00:00.000001+00:00', position]));
    });

    it('shows no check time, and says the AI summary note once at the foot of the page', () => {
        const event = (id: string, fullName: string | null, summary: boolean) => ({
            id, username: `u${id}`, full_name: fullName, detected_at: '2026-12-18T17:44:20Z', is_private: false, detail_status: 'done',
            profile: { followersCount: 1, followingCount: 1, postsCount: 2 },
            images: [{ key: 'k0', role: 'post', shortCode: 'A' }, { key: 'k1', role: 'post', shortCode: 'A' }],
            summary: summary ? { headline: '소개', description: '설명', interest: null, posts: null, tags: [], gender: 'unknown' } : null,
        });
        const html = renderToStaticMarkup(createElement(CherryReportView, {
            data: { report: { new_count: 2, report_date: '2026-12-19' }, targetUsername: 'target',
                events: [event('1', '민경', true), event('2', null, true)] } as never,
            imagePath: (eventId: string, index: number) => `/i/${eventId}/${index}`,
        }));
        expect(html).not.toContain('확인 시각');
        expect(html.split('AI가 요약했어요').length - 1).toBe(1);
        expect(html.lastIndexOf('AI가 요약했어요')).toBeGreaterThan(html.lastIndexOf('인스타그램에서 보기'));
        expect(html).toContain('<dd>여성</dd>');
        expect(html.match(/src="\/i\/1\/\d"/g)).toHaveLength(2);
    });

    it('keeps report images under their own unguessable keys', () => {
        const key = cherryImageKey('sub', 'event', 'profile', 'x'.repeat(32));
        expect(isCherryImageKey(key)).toBe(true);
        expect(isCherryImageKey('v1/abc/target/def.webp')).toBe(false);
        expect(cherryImageKey('sub', 'event', 'post-0', 'x'.repeat(32))).not.toBe(key);
        expect(() => cherryImageKey('sub', 'event', 'profile', '')).toThrow();
    });
});
