import type { AnalysisResultPageV1 } from '@/lib/contracts/analysis-v2';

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
        const clause = /^(.*?)(확인되|보이|읽히|남아 있|있|없|남겼|이어지|띄|눌렀|드러나|하)(?:지만|며|는데|고)$/u.exec(lead);
        if (!clause) return [];
        const finishes: Record<string, string> = {
            확인되: '보여요', 보이: '보여요', 읽히: '읽혀요', '남아 있': '남아 있어요',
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

export function ownerRiskLines(account: Account, summary: AnalysisResultPageV1['summary']): string[] {
    if (!account.highRiskNarrative) return [];
    const [style, interaction] = account.highRiskNarrative;
    const evidence = account.ownerEvidence;
    const candidate = subject(account.fullName, account.instagramId);
    const target = subject(summary.targetFullName, summary.targetInstagramId);
    const lines = publishedObservations(style);
    const observations = publishedObservations(interaction);
    const extraDirections = observations.filter(line => /태그|멘션/u.test(line));
    if (evidence?.commented) {
        lines.push(evidence.quote
            ? `${candidate}이 ${target} 게시물에 남긴 댓글을 보세요. “${evidence.quote}”`
            : `${candidate}이 ${target} 게시물에 직접 댓글을 남겼어요.`);
        if (evidence.liked && evidence.likedBack) {
            lines.push('댓글에서 끝나지 않았어요. 서로의 게시물에 좋아요도 눌렀어요.');
        } else if (evidence.likedBack) {
            lines.push(`${target}도 ${candidate} 게시물에 좋아요를 눌렀어요. 한쪽만 반응한 게 아니네요.`);
        } else if (evidence.liked) {
            lines.push('좋아요만 누르고 지나갈 수도 있었는데, 댓글까지 남겼네요.');
        }
        if (!evidence.liked && !evidence.likedBack && evidence.quote) lines.push('그냥 지나치기엔 눈에 밟히는 한마디예요.');
        if (extraDirections.length) lines.push(...extraDirections);
    } else if (evidence?.liked && evidence.likedBack) {
        lines.push(`${candidate}과 ${target}, 서로의 게시물에 좋아요를 남겼어요.`);
    } else if (evidence?.liked || evidence?.likedBack) {
        const [from, to] = evidence.liked ? [candidate, target] : [target, candidate];
        lines.push(`${from}이 ${to} 게시물에 좋아요를 눌렀어요.`);
    } else {
        // Historical reports may have only the published narrative. Retain any
        // independent observation; never reconstruct a quote from a keyword.
        if (observations.length) lines.push(conversationalOverview(observations.join(' ')));
        else lines.push(`${candidate}과 ${target}은 서로 팔로우하고 있어요.`);
    }
    if (evidence && !evidence.commented && (evidence.liked || evidence.likedBack)) lines.push(...extraDirections);
    return lines.length <= 2 ? lines : [lines[0]!, lines.slice(1).join(' ')];
}
