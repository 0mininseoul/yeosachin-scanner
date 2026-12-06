import type { Metadata } from 'next';

const PREVIEWS = {
    home: { title: '체리 · 남친 맞팔 알리미', image: '/cherry/og-home.jpg' },
    report: { title: '새 맞팔 리포트 · 체리', image: '/cherry/og-report.jpg' },
} as const;

/**
 * Link-preview tags for the pages our texts link to. A page's openGraph replaces its layout's whole object,
 * so each kind carries every field. No account names: the preview is fetched before anyone signs in.
 */
export function cherryOpenGraph(kind: keyof typeof PREVIEWS): Pick<Metadata, 'openGraph' | 'twitter'> {
    const { title, image } = PREVIEWS[kind];
    const description = '등록한 공개 계정의 새 맞팔을 확인해 알려드려요.';
    const images = [{ url: image, width: 1200, height: 630, alt: title }];
    return {
        openGraph: { type: 'website', locale: 'ko_KR', siteName: '체리', title, description, images },
        twitter: { card: 'summary_large_image', title, description, images: [image] },
    };
}
