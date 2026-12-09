import type { Metadata } from 'next';
import Link from 'next/link';
import { CherryBar } from '@/components/cherry/shell';

export const metadata: Metadata = {
    title: '체리 구독 해지 및 환불 안내',
    alternates: { canonical: '/cherry/refund' },
};

const PAYMENT = [
    '체리는 1개월 또는 6개월마다 자동 결제되는 정기 구독이에요. 이용 기간은 결제일부터 다음 결제일 전까지예요.',
    '결제 금액은 결제 전 화면과 결제창에 보이는 금액이에요. 6개월 구독은 6개월마다 한 번 결제돼요.',
    '언제든 해지할 수 있어요. 해지하면 다음 결제일부터 청구되지 않고, 이미 결제한 기간이 끝날 때까지 이용할 수 있어요.',
    '해지 방법은 내 서비스 화면에서 안내하고, contact@ascentum.co.kr로 요청해도 돼요.',
];
const REFUND = [
    '결제 후 24시간 안에 첫 목록이 저장되지 않으면 전액 환불받을 수 있어요.',
    '등록한 계정이 비공개로 바뀌거나 확인할 수 없게 되어 이용을 멈추면, 남은 기간 요금을 일할 계산해 환불해요.',
    '등록한 계정의 본인 요청이 확인되어 확인을 영구히 멈추면, 남은 기간 요금을 일할 계산해 환불해요.',
    '그 밖의 청약철회와 환불은 관계 법령과 이용약관을 따르고, contact@ascentum.co.kr로 문의할 수 있어요.',
];
const RESERVATION = [
    '사전예약 혜택가는 사전예약 명단의 휴대폰 번호·이메일과 일치하는 회원만 받을 수 있어요.',
    '혜택가로는 2027년 11월 30일까지 시작할 수 있고, 구독을 유지하는 동안 혜택가로 갱신돼요.',
    '해지한 뒤 다시 시작하는 것도 2027년 11월 30일까지만 혜택가로 할 수 있어요.',
    '예약 1건은 회원 1명만 쓸 수 있고, 다른 사람에게 넘길 수 없어요.',
    "'앞으로 추가될 기능 먼저 이용'은 새 기능을 사전예약자에게 먼저 여는 것이고, 특정 기능이나 시점을 약속하지 않아요.",
];

function Section({ title, items }: { title: string; items: string[] }) {
    return <section className="ch-section">
        <h2 className="ch-heading">{title}</h2>
        <ul className="list-disc space-y-2 pl-5">{items.map(item => <li key={item}>{item}</li>)}</ul>
    </section>;
}

export default function CherryRefundPage() {
    return (
        <main className="ch-column">
            <CherryBar />
            <h1 className="ch-title">체리 구독 해지 및 환불 안내</h1>
            <Section title="자동 결제와 해지" items={PAYMENT} />
            <Section title="환불" items={REFUND} />
            <Section title="사전예약 혜택가 조건" items={RESERVATION} />
            <p className="ch-note" style={{ marginTop: 24 }}>
                자세한 조건은 <Link href="/cherry/terms#subscription" className="underline">체리 이용약관</Link> 제7조부터 제9조까지를 따라요.
            </p>
        </main>
    );
}
