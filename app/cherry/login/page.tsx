import { redirect } from 'next/navigation';
import { CherryBar } from '@/components/cherry/shell';
import { CherrySignIn } from '@/components/cherry/sign-in';
import { isCherryPath } from '@/lib/services/cherry/paths';
import { cherryUser } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
    account_unavailable: '이용할 수 없는 계정이에요. contact@ascentum.co.kr로 문의해 주세요.',
    email_unverified: '카카오 계정의 이메일 인증이 필요해요. 카카오계정 설정에서 이메일을 인증한 뒤 다시 로그인해 주세요.',
};

/** Cherry's own sign-in screen, so a Cherry member never lands on the analyzer's. */
export default async function CherryLoginPage({ searchParams }: {
    searchParams: Promise<{ redirectTo?: string | string[]; error?: string | string[] }>;
}) {
    const query = await searchParams;
    const requested = typeof query.redirectTo === 'string' ? query.redirectTo : '';
    // Only a Cherry screen may follow, never an outside address.
    const destination = isCherryPath(requested) && !requested.startsWith('//') ? requested : '/cherry/home';
    if (await cherryUser()) redirect(destination);
    const error = typeof query.error === 'string' ? query.error : null;
    return <main className="ch-column">
        <CherryBar />
        <CherrySignIn title="체리 로그인" lead="카카오 계정으로 로그인하면 이어서 진행돼요." redirectTo={destination} />
        {error ? <p className="ch-error" role="alert" style={{ marginTop: 16 }}>{ERRORS[error] ?? '로그인을 마치지 못했어요. 다시 시도해 주세요.'}</p> : null}
    </main>;
}
