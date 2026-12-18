type PayWindow = Window & { AUTHNICE?: { requestPay: (args: Record<string, unknown>) => void } };

let pending: Promise<void> | undefined;

export async function openNicepay(data: Record<string, unknown>, onError: () => void) {
    const host = window as PayWindow;
    if (!host.AUTHNICE) {
        pending ??= new Promise<void>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://pay.nicepay.co.kr/v1/js/';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('NICEPAY_LOAD'));
            document.head.appendChild(script);
        }).finally(() => { pending = undefined; });
        await pending;
    }
    if (!host.AUTHNICE) throw new Error('NICEPAY_LOAD');
    host.AUTHNICE.requestPay({
        clientId: data.clientId, method: 'kakaopay', isBill: 'Y', amount: 0, orderId: data.registration,
        goodsName: '체리 월 정기구독', mallUserId: data.mallUserId,
        returnUrl: new URL('/api/cherry/nicepay/return', window.location.origin).href, fnError: onError,
    });
}
