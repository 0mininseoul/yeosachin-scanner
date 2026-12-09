import { redirect } from 'next/navigation';
import { CherryKakaoRedirect } from '@/components/cherry/kakao-redirect';
import { CherryBar } from '@/components/cherry/shell';
import { isCherryPath } from '@/lib/services/cherry/paths';
import { cherryUser } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';

/**
 * Straight to Kakao, for the Cherry landing's login dialog: the landing is served from the Cherry host and cannot start
 * a login for the main host itself, so its Kakao button opens this page, which hands over to Kakao at once.
 */
export default async function CherryKakaoLoginPage({ searchParams }: {
    searchParams: Promise<{ redirectTo?: string | string[] }>;
}) {
    const query = await searchParams;
    const requested = typeof query.redirectTo === 'string' ? query.redirectTo : '';
    // Only a Cherry screen may follow, never an outside address.
    const destination = isCherryPath(requested) && !requested.startsWith('//') ? requested : '/cherry/home';
    if (await cherryUser()) redirect(destination);
    return <main className="ch-column">
        <CherryBar />
        <CherryKakaoRedirect redirectTo={destination} />
    </main>;
}
