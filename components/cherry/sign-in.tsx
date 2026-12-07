import { AuthButtons } from '@/components/auth-buttons';

/** `switchAccount` asks Kakao for the account again instead of reusing the one it remembers. */
export function CherrySignIn({ title, lead, redirectTo, switchAccount = false }: {
    title: string; lead: string; redirectTo: string; switchAccount?: boolean;
}) {
    return <>
        <h1 className="ch-title">{title}</h1>
        <p className="ch-lead">{lead}</p>
        <div className="ch-form ch-kakao">
            <AuthButtons redirectTo={redirectTo} promptKakaoLogin={switchAccount} kakaoLabel={switchAccount ? '다른 카카오 계정으로 로그인' : '카카오로 로그인하기'} />
        </div>
    </>;
}
