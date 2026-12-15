import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const costModel = readFileSync(
    new URL('../../../docs/operations-cost-model.md', import.meta.url),
    'utf8'
);
const operations = readFileSync(
    new URL('../../../docs/groble-earlybird-operations.md', import.meta.url),
    'utf8'
);

describe('earlybird pricing operations contract', () => {
    it('documents the exact reference, checkout, discount, and stock values', () => {
        for (const source of [costModel, operations]) {
            expect(source).toContain('19,900원');
            expect(source).toContain('9,900원');
            expect(source).toContain('39,900원');
            expect(source).toContain('50%');
        }
        expect(operations).toMatch(/Basic 9,900원\/Standard 19,900원/);
        expect(operations).toMatch(/재고가 10건/);
    });

    it('uses the 8.69% fee only as a margin-planning assumption', () => {
        const feeRate = 0.0869;
        expect(Math.round(9_900 * (1 - feeRate))).toBe(9_040);
        expect(Math.round(19_900 * (1 - feeRate))).toBe(18_171);
        expect(costModel).toContain('9,039.69원');
        expect(costModel).toContain('18,170.69원');
        expect(costModel).toContain('9,040원');
        expect(costModel).toContain('18,171원');
        expect(costModel).toContain('결제 webhook 금액 검증에 사용하지 않고');
    });

    it('pins migration-first rollout and read-only checkout verification', () => {
        expect(operations).toContain(
            '20260812122517_update_earlybird_pricing_v5.sql'
        );
        expect(operations).toContain('EARLYBIRD_PRICING_REFRESH_REQUIRED');
        expect(operations).toContain('읽기 전용 회귀 검증');
        expect(operations).toContain(
            'Groble 대시보드나 상품 설정은 이 검증에서 변경하지 않는다.'
        );
    });

    it('documents the Pro column, its eligibility range and env names without any value', () => {
        expect(operations).toContain('| 정가 | 10,900원 | 20,900원 | 34,900원 | 49,900원 |');
        expect(operations).toContain('| 얼리버드 결제액 | 3,900원 | 6,900원 | 10,900원 | 14,900원 |');
        expect(operations).toContain('| 표시 할인율 | 64% | 67% | 69% | 70% |');
        expect(operations).toContain('1,200명을 넘고 둘 다 1,500명 이하');
        expect(operations).toMatch(/^GROBLE_PRO_PRODUCT_ID=<[^>]+>$/m);
        expect(operations).toMatch(/^GROBLE_PRO_PAYMENT_ADDRESS=<[^>]+>$/m);
        const envExample = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
        expect(envExample).toMatch(/^GROBLE_PRO_PRODUCT_ID=$/m);
        expect(envExample).toMatch(/^GROBLE_PRO_PAYMENT_ADDRESS=$/m);
    });

    it('does not retain the rejected Basic 4,900 KRW option in active docs', () => {
        expect([costModel, operations].join('\n')).not.toContain('4,900원');
    });
});
