import { Card } from './console-ui';

export function OrderLiveProgress({ orderId }: { orderId: string }) {
    return <Card title="분석 진행 화면" actions={
        <a className="ac-btn ac-btn--sm" href={`/admin0min/orders/${encodeURIComponent(orderId)}/progress`}
            target="_blank" rel="noopener noreferrer">실시간 진행 보기</a>
    }>{null}</Card>;
}
