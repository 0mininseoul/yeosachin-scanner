import { describe, expect, it } from 'vitest';
import { screenAnalysisV2OfficialAccount } from '../../../lib/services/analysis/v2-official-account-screening';
import { createHash } from 'node:crypto';
import {
    hasPetProfileTextSignal,
    koreanFemaleGivenName,
    PROFILE_TEXT_GENDER_RULE_V1_SOURCE,
} from '../../../lib/services/analysis/v2-profile-text-gender-rules';

describe('screenAnalysisV2OfficialAccount', () => {
    it('requires model image/group evidence plus independent bio/name signals', () => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName: 'Black Cherry Club',
            bio: 'Single [콜드브루] Out now · official band',
        })).toMatchObject({
            accountContext: 'official_group_or_brand',
            exclusionReason: 'model_group_context_plus_profile_signals',
            profileSignalCount: 4,
        });
    });

    it('corroborates the reported band fixture from only club plus release evidence', () => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName: 'Black Cherry Club',
            bio: 'Single [콜드브루] Out now',
        })).toEqual({
            accountContext: 'official_group_or_brand',
            exclusionReason: 'model_group_context_plus_profile_signals',
            profileSignalCount: 2,
        });
    });

    it.each([
        ['Sora Club', 'single today, I am out now shopping'],
        ['Sora Club', 'I am single today — out now shopping'],
        ['Sora Club', 'latest photos, out now'],
        ['Sora Club', 'listen now, single today'],
    ])('does not treat ordinary out-now language as music release evidence: %s / %s', (
        fullName,
        bio,
    ) => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName,
            bio,
        })).toEqual({
            accountContext: 'uncertain',
            exclusionReason: null,
            profileSignalCount: 0,
        });
    });

    it.each([
        ['Black Cherry Club', 'Single   [ 콜드브루 ]   OUT NOW'],
        ['Night Club', 'EP “봄밤” out now'],
        ['Blue Club', 'Latest album Summer Tape available now'],
        ['Blue Club', 'New single Blue Hour streaming now'],
    ])('accepts high-confidence release syntax across spacing and Unicode variants: %s / %s', (
        fullName,
        bio,
    ) => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName,
            bio,
        })).toEqual({
            accountContext: 'official_group_or_brand',
            exclusionReason: 'model_group_context_plus_profile_signals',
            profileSignalCount: 2,
        });
    });

    it('does not exclude a personal account from one ambiguous club word', () => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName: 'Sora club',
            bio: 'photos and coffee',
        })).toEqual({
            accountContext: 'uncertain',
            exclusionReason: null,
            profileSignalCount: 0,
        });
    });

    it.each([
        ['Running Club', 'weekend photos and coffee'],
        ['Book Club', 'my favorite album is on repeat'],
        ['Lunch Club', 'single person, not a group'],
        ['Black Cherry Clubhouse', 'Single [콜드브루] Out now'],
    ])('does not turn a personal club phrase into organization evidence: %s', (
        fullName,
        bio,
    ) => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName,
            bio,
        })).toMatchObject({
            accountContext: 'uncertain',
            exclusionReason: null,
        });
    });

    it('never promotes profile text without model group evidence', () => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'personal',
            fullName: 'Official Band Records',
            bio: 'new single out now',
        }).accountContext).toBe('uncertain');
    });

    it.each([
        'since recording',
        'recording communityservice',
        'accompany labelmaker',
        'homestudioish teammate',
        'officially collectivework',
        '소company원 개인일기',
    ])('does not count English organization substrings: %s', bio => {
        expect(screenAnalysisV2OfficialAccount({
            modelAccountContext: 'official_group_or_brand',
            fullName: 'A personal name',
            bio,
        })).toEqual({
            accountContext: 'uncertain',
            exclusionReason: null,
            profileSignalCount: 0,
        });
    });
});

describe('profile-text gender rules', () => {
    it.each([
        ['신지아', '지아'], ['예린', '예린'], ['다율', '다율'], ['소율', '소율'], ['최서진', '서진'],
        ['♡예린♡', '예린'], ['김 지아', '지아'], ['남궁예린', '예린'], ['예린🐰', '예린'],
        ['지아❤️', '지아'], ['☀️지아', '지아'], ['👩‍❤️‍👨 예린', '예린'],
    ])('reads %s as the female given name %s', (fullName, given) => {
        expect(koreanFemaleGivenName(fullName)).toBe(given);
    });

    it.each([
        // Unlisted or shared by men, initials, single syllables, empty names.
        '지우', '박지민', '이수빈', '김민호', '김정은', '안희정', '주연', '경희', 'ㅇㄱㅌ', '변', '', '   ', null,
        // Any other letter or digit means it is not a bare Korean name.
        'Jia 지아', '지아22', '지아 카페', '지아님', '울산강남중학교12축구', 'Taejeong FC',
    ])('does not read %s as a female given name', fullName => {
        expect(koreanFemaleGivenName(fullName)).toBeNull();
    });

    it('reads only the surname form when asked', () => {
        expect(koreanFemaleGivenName('최서진', { requireSurname: true })).toBe('서진');
        expect(koreanFemaleGivenName('서진', { requireSurname: true })).toBeNull();
        expect(koreanFemaleGivenName('보미', { requireSurname: true })).toBeNull();
    });

    it.each([
        ['몽이네🐶', ''], ['코코', '강아지 일상'], ['서진', 'cat lover'], ['예린', '집사 3년차'],
        ['댕댕이 산책', null], ['Coco', 'my puppy'], ['냥이', ''], ['보리', '반려견 보리'],
    ])('finds a pet in %s / %s', (fullName, bio) => {
        expect(hasPetProfileTextSignal({ fullName, bio })).toBe(true);
    });

    it.each(['coco_dog', 'meong.2', 'nyang_i', 'my.cats'])('finds a pet in the username %s', username => {
        expect(hasPetProfileTextSignal({ username, fullName: '최서진', bio: '' })).toBe(true);
    });

    it.each([
        ['최서진', ''], ['서진', 'catherine'], ['카펫 가게', ''], ['최서진', '트럼펫 연주'], [null, null],
        // Ordinary words around pet syllables.
        ['예린', '그냥 일상'], ['지아', '반려자와 함께'], ['서진', '고양이상'], ['예린', '댕기 머리'],
        ['지아', '포메이션 연습'], ['서진', '코기토'], ['예린🐰', ''],
    ])('finds no pet in %s / %s', (fullName, bio) => {
        expect(hasPetProfileTextSignal({ fullName, bio })).toBe(false);
    });

    it.each(['seojin_choi', 'dogyeong.kim', 'catherine_', 'scatter'])('finds no pet in the username %s', username => {
        expect(hasPetProfileTextSignal({ username, fullName: '최서진', bio: '' })).toBe(false);
    });

    it('keeps the v1 lists frozen (stored checkpoints are re-validated with them)', () => {
        expect(createHash('sha256').update(PROFILE_TEXT_GENDER_RULE_V1_SOURCE).digest('hex'))
            .toBe('03f6c26a87f84b7cea7dd0b05c3aaf23efbee1a5208352904644b72d11e25448');
    });
});
