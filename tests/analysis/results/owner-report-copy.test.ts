import { describe, expect, it } from 'vitest';
import type { AnalysisResultPageV1 } from '@/lib/contracts/analysis-v2';
import { conversationalOverview, ownerRiskLines } from '@/lib/services/analysis/owner-report-copy';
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

    it('preserves a verified tag and feed observation when hiding boilerplate', () => {
        expect(ownerRiskLines(account, summary)).toEqual(['피드에서 여행 사진이 눈에 띄어요.', '민지님이 준호님을 태그한 흔적은 보여요.']);
    });

    it('quotes the supplied comment verbatim and preserves other observed directions', () => {
        const copy = ownerRiskLines({ ...account, ownerEvidence: { commented: true, quote: '사진 느낌 좋다!', liked: true, likedBack: true } }, summary).join(' ');
        expect(copy).toContain('민지님이 준호님 게시물에 남긴 댓글');
        expect(copy).toContain('“사진 느낌 좋다!”');
        expect(copy).toContain('서로의 게시물에 좋아요');
        expect(copy).toContain('민지님이 준호님을 태그');
        expect(copy).not.toMatch(/표본|누락|이미지 인상만/);
    });
});
