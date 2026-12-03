import type { AnalysisResultPageV1 } from '@/lib/contracts/analysis-v2';

import { interactionCardSentences } from './narrative-privacy';

type Account = AnalysisResultPageV1['femaleAccounts'][number];

function hasFinalConsonant(value: string) {
    const syllable = value.charCodeAt(value.length - 1) - 0xac00;
    return syllable >= 0 && syllable <= 11171 && syllable % 28 !== 0;
}

// These are inflections, not word substitutions. Only edit a sentence ending
// outside quoted source material (an Instagram caption may contain full stops).
const endings: ReadonlyArray<readonly [RegExp, string]> = [
    [/(?:있습니다|있다)$/u, '있어요'], [/(?:없습니다|없다)$/u, '없어요'],
    [/(?:합니다|한다)$/u, '해요'], [/(?:됩니다|된다)$/u, '돼요'],
    [/(?:줍니다|준다)$/u, '줘요'], [/(?:옵니다|온다)$/u, '와요'],
    [/(?:보입니다|보인다)$/u, '보여요'], [/(?:납니다|난다)$/u, '나요'],
    [/(?:집니다|진다)$/u, '져요'], [/(?:냅니다|낸다)$/u, '내요'],
    [/(?:깁니다|긴다)$/u, '겨요'], [/(?:읽힙니다|읽힌다)$/u, '읽혀요'],
    [/(?:만듭니다|만든다)$/u, '만들어요'], [/(?:올립니다|올린다)$/u, '올려요'],
    [/(?:드러납니다|드러난다)$/u, '드러나요'], [/(?:띕니다|띈다)$/u, '띄어요'],
    [/(?:머뭅니다|머문다)$/u, '머물러요'], [/(?:다룹니다|다룬다)$/u, '다뤄요'],
    [/(?:아닙니다|아니다)$/u, '아니에요'], [/(?:습니다|는다)$/u, ''],
];

function conversationalEnding(sentence: string) {
    const nounEnding = /(?:입니다|이다|(피드|계정|모습|기록|공간|스타일|프로필|편)다)$/u.exec(sentence);
    if (nounEnding && !/(?:보이다|아니다)$/u.test(sentence)) {
        const noun = sentence.slice(0, -nounEnding[0].length) + (nounEnding[1] ?? '');
        return noun + (hasFinalConsonant(noun) ? '이에요' : '예요');
    }
    for (const [pattern, ending] of endings) {
        const match = sentence.match(pattern);
        if (!match) continue;
        const stem = sentence.slice(0, -match[0].length);
        if (ending) return stem + ending;
        const vowel = Math.floor((stem.charCodeAt(stem.length - 1) - 0xac00) / 28) % 21;
        return stem + (vowel === 0 || vowel === 8 ? '아요' : '어요');
    }
    return sentence.replace(/([았었했됐])다$/u, '$1어요');
}

const quotedText = /(“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|「[^」]*」|『[^』]*』)/gu;

export function conversationalOverview(text: string): string {
    return text.split(quotedText).map((part, index) => index % 2 ? part :
        part.replace(/[^.!?]+(?=[.!?](?:\s|$)|$)/gu, conversationalEnding)
    ).join('');
}

const legacyMethodCopy = /이미지\s*인상만으로|수집\s*(?:범위|표본)|표본\s*(?:밖|외)|누락\s*(?:가능|되었|됐|될)|제공(?:된)?\s*범위/u;

function publishedObservations(text: string): string[] {
    return text.split(/(?<=[.!?])\s+/u).flatMap(sentence => {
        const method = sentence.search(legacyMethodCopy);
        if (method < 0) return [conversationalOverview(sentence)];
        // Only keep a complete, independently grounded clause before the caveat.
        const lead = sentence.slice(0, method).trim().replace(/[,，]$/u, '').trim();
        const clause = /^(.*?)(확인되|보여주|보이|읽히|남아 있|있|없|남겼|이어지|띄|눌렀|드러나|하)(?:지만|며|는데|고|나)$/u.exec(lead);
        if (!clause) return [];
        const finishes: Record<string, string> = {
            확인되: '보여요', 보여주: '보여줘요', 보이: '보여요', 읽히: '읽혀요', '남아 있': '남아 있어요',
            있: '있어요', 없: '없어요', 남겼: '남겼어요', 이어지: '이어져요',
            띄: '띄어요', 눌렀: '눌렀어요', 드러나: '드러나요', 하: '해요',
        };
        return [clause[1] + finishes[clause[2]!] + '.'];
    });
}

function subject(name: string | null | undefined, handle: string) {
    const label = name?.trim() || `@${handle}`;
    return label.endsWith('님') ? label : `${label}님`;
}

export function ownerCardComments(account: Account): (string | null)[] {
    return account.ownerActivity?.comments
        ?? (account.ownerEvidence?.quote ? [account.ownerEvidence.quote] : []);
}

function commentObservations(account: Account, candidate: string, target: string): string[] {
    const activity = account.ownerActivity;
    if (!activity?.comments.length) return account.ownerEvidence?.commented
        ? [`${candidate}이 ${target}의 게시물에 직접 댓글을 남겼어요.`] : [];
    const { comments, commentPosts, spanDays } = activity;
    const place = commentPosts > 1 ? `서로 다른 게시물 ${commentPosts}개에` : '게시물에';
    const lines = [`${candidate}이 ${target}의 ${place} 댓글을 ${comments.length}번 남겼어요.`];
    if (spanDays !== null && spanDays >= 180) {
        lines.push(`두 댓글 사이가 무려 ${spanDays}일이에요. 그만큼 시간이 흐른 뒤에도 다시 말을 걸었다는 대목이 눈에 띄어요.`);
    } else if (spanDays !== null && spanDays > 0) {
        lines.push(`한 번으로 끝났을까요? 댓글을 남기고 ${spanDays}일 뒤, ${target}의 댓글창에 ${candidate}이 다시 등장해요.`);
    }
    const question = comments.some(text => text && /[?？]/u.test(text));
    const exclamation = comments.some(text => text && /[!！]/u.test(text));
    if (question && exclamation) lines.push('물음표로 말을 걸고 느낌표로 반응했어요. 댓글창에서 두 말투가 어떻게 다른지 보세요.');
    else if (question) lines.push('눈에 띄는 건 물음표예요. 그냥 보고 지나가는 대신, 답을 건넬 여지를 남겼어요.');
    return lines;
}

function likeObservation(account: Account, candidate: string, target: string): string | undefined {
    const { likedPosts = 0, likeScope = null } = account.ownerActivity ?? {};
    const forward = likedPosts > 0 || account.ownerEvidence?.liked === true;
    const reverse = account.ownerEvidence?.likedBack === true;
    const most = likeScope !== null && likeScope >= 2 && likedPosts > likeScope / 2;
    const scope = most ? `최근 게시물 ${likeScope}개 중 ${likedPosts}개` : likedPosts > 0 ? `게시물 ${likedPosts}개` : '게시물';
    if (forward && reverse) {
        const detail = most ? ` ${target}의 ${scope}에 반응했으니, 최근 게시물 대부분이에요.` : '';
        return `${candidate}과 ${target}은 서로의 게시물에 좋아요를 눌렀어요.${detail}`;
    }
    if (forward) return most
        ? `${candidate}이 ${target}의 최근 게시물 대부분에 좋아요를 눌렀어요. 확인한 ${likeScope}개 중 ${likedPosts}개예요.`
        : `${candidate}이 ${target}의 ${scope}에 좋아요를 눌렀어요.`;
    if (reverse) return `${target}이 ${candidate}의 게시물에 좋아요를 눌렀어요.`;
}

export function ownerRiskLines(account: Account, summary: AnalysisResultPageV1['summary']): string[] {
    if (!account.highRiskNarrative) return [];
    const repeatsFollowStatus = (line: string) => /맞팔|팔로우|팔로잉/u.test(line);
    const sentences = interactionCardSentences(account.highRiskNarrative);
    if (sentences) {
        const details = sentences.filter(line => !repeatsFollowStatus(line));
        if (details.length) return details;
        const overview = conversationalOverview(account.oneLineOverview);
        return overview && !repeatsFollowStatus(overview) ? [overview] : [];
    }
    const candidate = subject(account.fullName, account.instagramId);
    const target = subject(summary.targetFullName, summary.targetInstagramId);
    const [feed, interaction] = account.highRiskNarrative;
    // Old published narratives sometimes embed a comment. Only the owner-only
    // evidence list renders its text, once per recorded interaction.
    const comments = ownerCardComments(account);
    const citesComment = (line: string) => /댓글/u.test(line)
        || comments.some(comment => comment !== null && line.includes(comment));
    const profile = publishedObservations(feed).filter(line => !citesComment(line));
    const overview = conversationalOverview(account.oneLineOverview);
    const hasDetails = Boolean(account.ownerEvidence || account.ownerActivity);
    const publishedInteractions = publishedObservations(interaction).filter(line => {
        if (/[“”"'‘’「」『』]/u.test(line) || comments.some(comment => comment && line.includes(comment))) return false;
        return hasDetails ? /태그|멘션/u.test(line) && !/댓글|좋아요/u.test(line) : true;
    });
    const lines = [...new Set([
        ...profile,
        ...commentObservations(account, candidate, target),
        likeObservation(account, candidate, target),
        ...publishedInteractions,
    ].filter((line): line is string => Boolean(line)))];
    if ((!profile.length || lines.length < 3) && overview && !citesComment(overview) && !lines.includes(overview)) lines.unshift(overview);
    return lines.filter(line => !repeatsFollowStatus(line));
}
