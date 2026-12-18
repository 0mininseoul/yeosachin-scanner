/**
 * Profile-text gender rules, pinned per paid order as
 * "profileTextGenderRule":"korean-name-pet-text-v1".
 *
 * 1. Korean female given name. Public accounts with no or few posts show a default picture and a
 *    name, and the AI stages read their gender as unknown. When the display name is only a
 *    Korean given name from the curated list below (optionally after a surname), and no stage
 *    read the account as male, it is a woman.
 * 2. A pet subject needs profile text. Pet photos alone do not make a pet account: the owner may
 *    post their dog. The model's pet subject stands only when the username, the display name or
 *    the bio also shows a pet.
 *
 * Both are pure text checks; the profile stage applies them and records the outcome. Stored
 * checkpoints are re-validated with these lists, so v1 is frozen: a changed list or pattern
 * needs a new rule version (tests/analysis/execution/v2-official-account-screening.test.ts
 * pins a digest).
 */
export const PROFILE_TEXT_GENDER_RULE = 'korean-name-pet-text-v1' as const;
export type ProfileTextGenderRule = typeof PROFILE_TEXT_GENDER_RULE;

/**
 * Clearly female two-syllable given names. Names commonly given to men too (지우, 지민, 유진,
 * 수빈, 지원, 지수, 수현, 민서, 윤서, 주연, 정은, 희정, 경희 …) are left out. 서진 and 다율
 * are in because the owner reviewed them as women's names on a paid order (d4c2de66, 2026-12-14).
 */
const KOREAN_FEMALE_GIVEN_NAMES: ReadonlySet<string> = new Set([
    '가영', '가윤', '가은',
    '규리',
    '나래', '나리', '나연', '나영', '나윤', '나은',
    '다솜', '다연', '다율', '다은', '다인', '다현',
    '라희',
    '리아',
    '미경', '미나', '미란', '미소', '미연', '미영', '미정', '미진', '미희',
    '민아', '민정', '민주', '민지', '민희',
    '보라', '보미', '보영', '보은',
    '서아', '서연', '서영', '서윤', '서은', '서진', '서현', '서희',
    '선미', '선아', '선영', '선희',
    '설아',
    '세아', '세연', '세은',
    '소연', '소영', '소윤', '소율', '소은', '소정', '소희',
    '수아', '수연', '수정', '수진', '수희',
    '순희',
    '슬기', '슬아',
    '시아', '시연', '시은',
    '아라', '아름', '아린', '아영', '아인',
    '연주', '연지', '연희',
    '영희',
    '예나', '예린', '예서', '예슬', '예원', '예은', '예지', '예진',
    '유나', '유리', '유정',
    '윤아', '윤지', '윤희',
    '은비', '은서', '은영', '은정', '은주', '은지', '은채', '은혜',
    '정아',
    '주아', '주희',
    '지아', '지연', '지영', '지유', '지윤', '지은', '지현', '지혜', '지희',
    '진아', '진희',
    '채린', '채아', '채원', '채윤', '채은',
    '태희',
    '하린', '하연', '하영', '하윤', '하은',
    '해린',
    '현아', '현정', '현주', '현지',
    '혜린', '혜수', '혜원', '혜인', '혜정', '혜지', '혜진',
    '희진',
]);

const KOREAN_SURNAMES: ReadonlySet<string> = new Set([
    '가', '간', '감', '강', '견', '경', '계', '고', '공', '곽', '구', '국', '권', '금', '기', '길',
    '김', '나', '남', '노', '도', '동', '두', '라', '류', '마', '맹', '명', '모', '목', '문', '민',
    '박', '반', '방', '배', '백', '범', '변', '복', '봉', '부', '빈', '사', '서', '석', '선', '설',
    '성', '소', '손', '송', '승', '시', '신', '심', '안', '양', '어', '엄', '여', '연', '염', '오',
    '옥', '온', '왕', '용', '우', '원', '위', '유', '육', '윤', '은', '음', '이', '인', '임', '장',
    '전', '정', '제', '조', '좌', '주', '지', '진', '차', '채', '천', '최', '추', '탁', '태', '편',
    '표', '피', '하', '한', '함', '허', '현', '형', '호', '홍', '화', '황',
]);
const KOREAN_COMPOUND_SURNAMES: ReadonlySet<string> = new Set([
    '남궁', '독고', '동방', '사공', '서문', '선우', '제갈', '황보',
]);

/** Letters, digits and marks other than complete Hangul syllables disqualify a display name. */
const NON_HANGUL_TEXT = /[\p{L}\p{N}\p{M}]/u;
const HANGUL_SYLLABLES = /[가-힣]/gu;
/** Emoji presentation selectors and joiners belong to the emoji they follow ("지아❤️"). */
const EMOJI_JOINERS = /[\uFE0E\uFE0F\u200D]/gu;

/**
 * The listed female given name a display name consists of, or null. Decorations (spaces,
 * emoji, symbols, punctuation) are ignored; any other letter or digit means it is not a bare
 * Korean name ("Jia 지아", "지아22" and "지아 카페" do not match). With requireSurname only the
 * surname form counts ("최서진", not "서진").
 */
export function koreanFemaleGivenName(
    fullName: string | null | undefined,
    options: { requireSurname?: boolean; alsoNames?: ReadonlySet<string> } = {},
): string | null {
    const value = fullName?.normalize('NFC').replace(EMOJI_JOINERS, '').trim() ?? '';
    if (!value || value.length > 40) return null;
    const hangul = value.match(HANGUL_SYLLABLES)?.join('') ?? '';
    if (NON_HANGUL_TEXT.test(value.replace(HANGUL_SYLLABLES, ''))) return null;
    const given = hangul.length === 2 && !options.requireSurname ? hangul
        : hangul.length === 3 && KOREAN_SURNAMES.has(hangul[0]!) ? hangul.slice(1)
            : hangul.length === 4 && KOREAN_COMPOUND_SURNAMES.has(hangul.slice(0, 2)) ? hangul.slice(2)
                : null;
    // alsoNames widens the list for a caller of its own (Cherry); v1 itself is unchanged.
    return given && (KOREAN_FEMALE_GIVEN_NAMES.has(given) || options.alsoNames?.has(given)) ? given : null;
}

// Lookarounds keep ordinary words out: 그냥, 반려자 (spouse), 고양이상 (a face type), 댕기,
// 포메이션, 코기토. Rabbit emoji are left out: they decorate names more often than they mean a pet.
const PET_PROFILE_TEXT = new RegExp([
    '강아지', '멍멍', '멍뭉', '멍이', '댕(?!기)', '(?<!그)냥', '고양이(?!상)', '야옹', '반려(?!자)', '집사',
    '견주', '애견', '애묘',
    '(?<!카|럼|퍼)펫', '퍼피', '푸들', '말티', '포메(?!이션)', '비숑', '시츄', '시바견', '웰시', '코기(?!토)',
    '리트리버', '진돗', '닥스훈트', '치와와', '요크셔', '슈나우저', '코숏', '햄스터', '앵무', '고슴도치',
    '(?<![\\p{L}\\p{N}_])(?:dogs?|doggy|doggo|pupp(?:y|ies)|pups?|cats?|kitty|kittens?|kitties|pets?|meow|woof'
        + '|corgi|poodle|maltese|pomeranian|bichon|shiba|retriever|hamster|bunny'
        + '|meong(?:i|ie|meong)?|nyang(?:i|ie)?|daeng(?:i|daeng)?)(?![\\p{L}\\p{N}_])',
    '🐶', '🐕', '🐩', '🦮', '🐱', '🐈', '🐾', '🐹', '🦜',
].join('|'), 'iu');

/**
 * True when the username, display name or bio names a pet (Korean or English words, pet
 * emoji). Username separators (., _ and digits) count as word breaks ("coco_dog", "meong2").
 */
export function hasPetProfileTextSignal(input: {
    username?: string | null;
    fullName: string | null | undefined;
    bio: string | null | undefined;
}): boolean {
    const username = input.username?.replace(/[._\d]+/gu, ' ') ?? null;
    return [username, input.fullName, input.bio].some(text => (
        !!text && PET_PROFILE_TEXT.test(text.normalize('NFC').slice(0, 2_200))
    ));
}

/** Digest input for the frozen v1 lists (see the module comment). */
export const PROFILE_TEXT_GENDER_RULE_V1_SOURCE = [
    [...KOREAN_FEMALE_GIVEN_NAMES].sort().join(','),
    [...KOREAN_SURNAMES].sort().join(','),
    [...KOREAN_COMPOUND_SURNAMES].sort().join(','),
    PET_PROFILE_TEXT.source,
    PET_PROFILE_TEXT.flags,
].join('\n');
