import type { Metadata } from 'next';

/** The landing a member came through: 남친 (bf), 짝남 (crush) or 전남친 (ex). */
export type CherryArm = 'bf' | 'crush' | 'ex';

const SUBJECTS: Record<CherryArm, string> = { bf: '남친', crush: '짝남', ex: '전남친' };
// Each landing's card without a deadline; the report card names no one, so every arm shares it.
const HOME_IMAGES: Record<CherryArm, string> = {
    bf: '/cherry/og-home.jpg', crush: '/cherry/og-crush-regular.jpg', ex: '/cherry/og-ex-regular.jpg',
};
const REPORT = { title: '새 맞팔 리포트 · 체리', image: '/cherry/og-report.jpg' } as const;

export function parseCherryArm(value: unknown): CherryArm {
    return value === 'crush' || value === 'ex' ? value : 'bf';
}

/** The landing the member saw before paying, then the subscription's ad arm; 남친 when neither says. */
export function cherryNoticeArm(member: { page?: string | null; variant?: string | null }): CherryArm {
    for (const value of [member.page, member.variant]) {
        if (value === 'bf' || value === 'crush' || value === 'ex') return value;
    }
    return 'bf';
}

export function cherryArmTitle(arm: CherryArm = 'bf'): string {
    return `체리 · ${SUBJECTS[arm]} 맞팔 알리미`;
}

/**
 * A text's link with the member's arm. `?a=` only picks the tab title and the link preview: it opens nothing
 * and is not the landing's ad arm (`v=`), so it never touches ad attribution. 남친 links stay bare.
 */
export function cherryArmLink(url: string, arm: CherryArm): string {
    return arm === 'bf' ? url : `${url}?a=${arm}`;
}

/**
 * Link-preview tags for the pages our texts link to. A page's openGraph replaces its layout's whole object,
 * so each kind carries every field. No account names: the preview is fetched before anyone signs in.
 */
export function cherryOpenGraph(kind: 'home' | 'report', arm: CherryArm = 'bf'): Pick<Metadata, 'openGraph' | 'twitter'> {
    const { title, image } = kind === 'home' ? { title: cherryArmTitle(arm), image: HOME_IMAGES[arm] } : REPORT;
    const description = '등록한 공개 계정의 새 맞팔을 확인해 알려드려요.';
    const images = [{ url: image, width: 1200, height: 630, alt: title }];
    return {
        openGraph: { type: 'website', locale: 'ko_KR', siteName: '체리', title, description, images },
        twitter: { card: 'summary_large_image', title, description, images: [image] },
    };
}

/** Metadata for a page a text links to: the tab title and the preview follow the link's `?a=`. */
export function cherryLinkMetadata(kind: 'home' | 'report', query: { a?: string | string[] }): Metadata {
    const arm = parseCherryArm(typeof query.a === 'string' ? query.a : undefined);
    return { title: cherryArmTitle(arm), ...cherryOpenGraph(kind, arm) };
}
