'use client';

import { CHERRY_EVENTS, trackEvent } from '@/lib/services/analytics';
import { CHERRY_KAKAO_CHANNEL_ADD_URL } from '@/lib/services/cherry/kakao-channel';

/**
 * After paying, members are asked to add the '체리' channel the Alimtalk comes from. Adding it is a convenience,
 * not a condition: Alimtalk reaches a KakaoTalk user either way, so the copy never says it is required.
 */
export function CherryChannelCard({ placement }: { placement: 'after_pay' | 'home' }) {
    return <section className="ch-channel">
        <div className="ch-channel-head">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/cherry/logo.png" width={48} height={48} alt="" />
            <div>
                <h2>{"카카오톡 채널 '체리'를 추가해 주세요"}</h2>
                <p>{"새 맞팔 알림은 카카오톡 '체리' 채널에서 알림톡으로 와요. 채널을 추가해 두면 카카오톡에서 체리 알림을 바로 찾을 수 있어요."}</p>
            </div>
        </div>
        <a className="ch-channel-add" href={CHERRY_KAKAO_CHANNEL_ADD_URL} target="_blank" rel="noopener"
            onClick={() => trackEvent(CHERRY_EVENTS.CHANNEL_ADD_CLICKED, { placement })}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/cherry/assets/kakao-symbol.svg" width={20} height={20} alt="" />카카오톡 채널 추가
        </a>
    </section>;
}
