import { describe, expect, it } from 'vitest';
import { storedRiskNarrativeLinesV1Schema, type AnalysisResultPageV1 } from '@/lib/contracts/analysis-v2';
import { conversationalOverview, ownerCardComments, ownerRiskLines } from '@/lib/services/analysis/owner-report-copy';
import { demoResultPage } from '@/lib/services/demo-analysis/demo-analysis';

const report = demoResultPage({ requestId: '123e4567-e89b-42d3-a456-426614174000', femaleCursor: null, privateCursor: null, pageSize: 1 });
const account: AnalysisResultPageV1['femaleAccounts'][number] = {
    ...report.femaleAccounts[0]!, fullName: '민지', highRiskNarrative: [
        '피드에서 여행 사진이 눈에 띄지만, 이미지 인상만으로 관계를 판단할 수는 없습니다.',
        '민지님이 준호님을 태그한 흔적은 확인되지만, 수집 표본 밖 누락 가능성은 남습니다.',
    ],
};
const summary = { ...report.summary, targetFullName: '준호' };

describe('owner report copy', () => {
    it.each([
        ['취미를 보여주는 피드다.', '취미를 보여주는 피드예요.'],
        ['퇴근길의 기록입니다.', '퇴근길의 기록이에요.'],
        ['즐거운 공간이다.', '즐거운 공간이에요.'],
        ['풍경을 담는다. 사진도 올린다.', '풍경을 담아요. 사진도 올려요.'],
        ['시선을 잡습니다.', '시선을 잡아요.'],
        ['“이 노래가 좋습니다. 또 들어요”라고 적혀 있습니다.', '“이 노래가 좋습니다. 또 들어요”라고 적혀 있어요.'],
    ])('%s', (text, expected) => expect(conversationalOverview(text)).toBe(expected));

    it('renders the three written sentences in order and keeps the original comment in its own list', () => {
        const lines = ['민지님이 준호님의 게시물에 댓글로 연주 이야기를 꺼냈어요.',
            '기타 소리가 궁금했나 봐요.', '다른 게시물에서도 댓글로 말을 걸었어요.'];
        const row = { ...account, highRiskNarrative: [lines[0], lines[1] + ' ' + lines[2]] as [string, string],
            ownerActivity: { comments: ['무슨 기타야?'], commentPosts: 1, spanDays: null, likedPosts: 0, likeScope: null } };
        expect(ownerRiskLines(row, summary)).toEqual(lines);
        expect(ownerCardComments(row)).toEqual(['무슨 기타야?']);
    });

    it('preserves a verified tag and feed observation when hiding boilerplate', () => {
        const lines = ownerRiskLines(account, summary);
        expect(lines.join(' ')).not.toMatch(/맞팔|팔로우/u);
        expect(lines).toEqual(expect.arrayContaining(['피드에서 여행 사진이 눈에 띄어요.', '민지님이 준호님을 태그한 흔적은 보여요.']));
    });

    it('renders candidate-specific profile copy and hides old mutual-follow boilerplate', () => {
        const lines = ['민지님의 게시물 캡션에는 필름카메라가 나와요.',
            '왜 하필 간판을 필름에 남겼을까요?', '이 피드가 오래된 간판으로 이어지는 이유가 뭘까요?'];
        const updated = { ...account, highRiskNarrative: [lines[0], lines[1] + ' ' + lines[2]] as [string, string] };
        expect(storedRiskNarrativeLinesV1Schema.safeParse(updated.highRiskNarrative).success).toBe(true);
        expect(ownerRiskLines(updated, summary)).toEqual(lines);
        const previous = { ...account, highRiskNarrative: [
            '민지님과 준호님은 서로 팔로우하고 있어요.',
            '두 계정의 접점은 맞팔 목록에서 볼 수 있어요. 이 연결은 양쪽 계정의 팔로우 목록에 나란히 남아 있어요.',
        ] as [string, string] };
        expect(ownerRiskLines(previous, summary).join(' ')).not.toMatch(/팔로우|맞팔/u);
    });

    it('keeps a distinct feed observation joined to an old caveat', () => {
        for (const [phrase, expected] of [
            ['바닷가에서 보낸 하루를 보여주나', '바닷가에서 보낸 하루를 보여줘요.'],
            ['무대 의상으로 연출하나', '무대 의상으로 연출해요.'],
        ]) {
            const lines = ownerRiskLines({ ...account, highRiskNarrative: [phrase + ', 이미지 인상만으로 관계를 판단할 수는 없습니다.', ''] }, summary);
            expect(lines).toContain(expected);
        }
        expect(ownerCardComments({ ...account, ownerEvidence: { commented: true, quote: null, liked: false, likedBack: false } })).toEqual([]);
    });

    const observed = {
        ...account,
        ownerEvidence: { commented: true, quote: '사진 느낌 좋다!', liked: true, likedBack: true },
        ownerActivity: { comments: ['사진 느낌 좋다!', '사진 느낌 좋다!', null], commentPosts: 2, spanDays: 276, likedPosts: 3, likeScope: 4 },
    };

    it('keeps every recorded comment separate from the narrative, including repeat and empty bodies', () => {
        expect(ownerCardComments(observed)).toEqual(['사진 느낌 좋다!', '사진 느낌 좋다!', null]);
        const lines = ownerRiskLines(observed, summary);
        expect(lines.length).toBeGreaterThanOrEqual(3);
        const copy = lines.join(' ');
        expect(copy).toContain('게시물 2개에 댓글을 3번');
        expect(copy).toContain('276일');
        expect(copy).toContain('서로의 게시물에 좋아요');
        expect(copy).toContain('최근 게시물 대부분');
        expect(copy).toContain('민지님이 준호님을 태그');
        expect(copy).not.toMatch(/사진 느낌|표본|누락|이미지 인상만/);
    });

    it('requires a known majority and independently observed directions', () => {
        const account = { ...observed, ownerEvidence: { ...observed.ownerEvidence, likedBack: false } };
        for (const likeScope of [4, null]) {
            const copy = ownerRiskLines({ ...account, ownerActivity: { ...account.ownerActivity, likedPosts: 2, likeScope } }, summary).join(' ');
            expect(copy).toContain('게시물 2개에 좋아요');
            expect(copy).not.toMatch(/대부분|서로의 게시물/);
        }
        const reverse = { ...account, ownerActivity: { ...account.ownerActivity, likedPosts: 0 }, ownerEvidence: { ...account.ownerEvidence, liked: false, likedBack: true } };
        expect(ownerRiskLines(reverse, summary).join(' ')).toContain('준호님이 민지님의 게시물에 좋아요');
        expect(ownerCardComments({ ...account, ownerActivity: undefined })).toEqual(['사진 느낌 좋다!']);
    });
});
