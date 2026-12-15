import { describe, expect, it } from 'vitest';
import { getGrobleCheckoutUrl, readGrobleConfig } from '../../../lib/services/groble/config';

const VALID_ENV = {
    GROBLE_BASIC_PRODUCT_ID: 'basic_product-01',
    GROBLE_STANDARD_PRODUCT_ID: 'standard_product-01',
    GROBLE_BASIC_PAYMENT_ADDRESS: 'basic-checkout-a1',
    GROBLE_STANDARD_PAYMENT_ADDRESS: 'standard-checkout-b2',
    GROBLE_WEBHOOK_SECRET: 'current-secret',
    GROBLE_WEBHOOK_PREVIOUS_SECRET: 'previous-secret',
};

describe('Groble server configuration', () => {
    it('requires existing product IDs, distinct payment addresses, and the webhook secret', () => {
        expect(() => readGrobleConfig({})).toThrow('GROBLE_BASIC_PRODUCT_ID');
        expect(() => readGrobleConfig({
            GROBLE_BASIC_PRODUCT_ID: 'basic',
            GROBLE_STANDARD_PRODUCT_ID: 'standard',
        })).toThrow('GROBLE_BASIC_PAYMENT_ADDRESS');
    });

    it('rejects product IDs and payment addresses that could alter the checkout path', () => {
        expect(() => readGrobleConfig({
            ...VALID_ENV,
            GROBLE_BASIC_PRODUCT_ID: '../basic?redirect=https://example.com',
        })).toThrow('GROBLE_BASIC_PRODUCT_ID');
        expect(() => readGrobleConfig({
            ...VALID_ENV,
            GROBLE_BASIC_PAYMENT_ADDRESS: '../basic?redirect=https://example.com',
        })).toThrow('GROBLE_BASIC_PAYMENT_ADDRESS');
    });

    it('requires distinct product IDs and payment addresses for the two paid plans', () => {
        expect(() => readGrobleConfig({
            ...VALID_ENV,
            GROBLE_STANDARD_PRODUCT_ID: VALID_ENV.GROBLE_BASIC_PRODUCT_ID,
        })).toThrow('GROBLE_PRODUCT_IDS_MUST_BE_DISTINCT');
        expect(() => readGrobleConfig({
            ...VALID_ENV,
            GROBLE_STANDARD_PAYMENT_ADDRESS: VALID_ENV.GROBLE_BASIC_PAYMENT_ADDRESS,
        })).toThrow('GROBLE_PAYMENT_ADDRESSES_MUST_BE_DISTINCT');
    });

    it('builds only allowlisted Groble payment URLs for paid plans', () => {
        const config = readGrobleConfig(VALID_ENV);

        expect(getGrobleCheckoutUrl(
            'basic',
            'ord.0123456789abcdef0123456789abcdef',
            config
        )).toBe(
            'https://groble.im/payment/basic-checkout-a1'
            + '?ref=ord.0123456789abcdef0123456789abcdef'
        );
        expect(getGrobleCheckoutUrl(
            'standard',
            'ord.fedcba9876543210fedcba9876543210',
            config
        )).toBe(
            'https://groble.im/payment/standard-checkout-b2'
            + '?ref=ord.fedcba9876543210fedcba9876543210'
        );
        expect(config.productIds).toEqual({
            basic: 'basic_product-01',
            standard: 'standard_product-01',
        });
    });

    it('rejects a checkout reference outside the server-issued format', () => {
        const config = readGrobleConfig(VALID_ENV);

        expect(() => getGrobleCheckoutUrl('basic', 'buyer@example.com', config))
            .toThrow('INVALID_GROBLE_SELLER_REFERENCE');
    });

    it('enables Plus only when both dedicated Groble values are configured', () => {
        expect(() => readGrobleConfig({ ...VALID_ENV, GROBLE_PLUS_PRODUCT_ID: 'plus-product' }))
            .toThrow('GROBLE_PLUS_PAYMENT_ADDRESS');
        const config = readGrobleConfig({
            ...VALID_ENV,
            GROBLE_PLUS_PRODUCT_ID: 'plus-product',
            GROBLE_PLUS_PAYMENT_ADDRESS: 'plus-checkout',
        });
        expect(config.productIds.plus).toBe('plus-product');
        expect(getGrobleCheckoutUrl('plus', 'ord.0123456789abcdef0123456789abcdef', config))
            .toBe('https://groble.im/payment/plus-checkout?ref=ord.0123456789abcdef0123456789abcdef');
        expect(() => getGrobleCheckoutUrl('plus', 'ord.0123456789abcdef0123456789abcdef', readGrobleConfig(VALID_ENV)))
            .toThrow('GROBLE_PLUS_PAYMENT_ADDRESS');
    });

    it('keeps Pro optional: a config without Pro parses and its checkout names the missing Pro address', () => {
        const config = readGrobleConfig(VALID_ENV);
        expect(config.productIds.pro).toBeUndefined();
        expect(() => getGrobleCheckoutUrl('pro', 'ord.0123456789abcdef0123456789abcdef', config))
            .toThrow('GROBLE_PRO_PAYMENT_ADDRESS missing');
        expect(() => readGrobleConfig({ ...VALID_ENV, GROBLE_PRO_PRODUCT_ID: 'pro-product' }))
            .toThrow('GROBLE_PRO_PAYMENT_ADDRESS');
    });

    it('requires Pro product ids and payment addresses to differ from every other plan', () => {
        const withPlusAndPro = {
            ...VALID_ENV,
            GROBLE_PLUS_PRODUCT_ID: 'plus-product',
            GROBLE_PLUS_PAYMENT_ADDRESS: 'plus-checkout',
            GROBLE_PRO_PRODUCT_ID: 'pro-product',
            GROBLE_PRO_PAYMENT_ADDRESS: 'pro-checkout',
        };
        expect(() => readGrobleConfig(withPlusAndPro)).not.toThrow();
        expect(() => readGrobleConfig({ ...withPlusAndPro, GROBLE_PRO_PRODUCT_ID: 'plus-product' }))
            .toThrow('GROBLE_PRODUCT_IDS_MUST_BE_DISTINCT');
        expect(() => readGrobleConfig({
            ...VALID_ENV,
            GROBLE_PRO_PRODUCT_ID: 'pro-product',
            GROBLE_PRO_PAYMENT_ADDRESS: VALID_ENV.GROBLE_BASIC_PAYMENT_ADDRESS,
        })).toThrow('GROBLE_PAYMENT_ADDRESSES_MUST_BE_DISTINCT');
    });

    it('parses a production-shaped config whose plan id equals its own payment address', () => {
        const config = readGrobleConfig({
            GROBLE_BASIC_PRODUCT_ID: 'AbC123',
            GROBLE_BASIC_PAYMENT_ADDRESS: 'AbC123',
            GROBLE_STANDARD_PRODUCT_ID: 'DeF456',
            GROBLE_STANDARD_PAYMENT_ADDRESS: 'DeF456',
            GROBLE_PLUS_PRODUCT_ID: 'GhI789',
            GROBLE_PLUS_PAYMENT_ADDRESS: 'GhI789',
            GROBLE_PRO_PRODUCT_ID: 'JkL012',
            GROBLE_PRO_PAYMENT_ADDRESS: 'JkL012',
            GROBLE_WEBHOOK_SECRET: 'current-secret',
        });
        expect(config.productIds.pro).toBe('JkL012');
        expect(getGrobleCheckoutUrl('pro', 'ord.0123456789abcdef0123456789abcdef', config))
            .toBe('https://groble.im/payment/JkL012?ref=ord.0123456789abcdef0123456789abcdef');
    });
});
