import { z } from 'zod';
import type { PaidEarlybirdPlanId } from '@/lib/domain/earlybird/catalog';
import { parseGrobleSellerReference } from '@/lib/services/earlybird/seller-reference';

const productIdSchema = z.string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/);

const secretSchema = z.string().min(1).max(1_024);

type GrobleItems = Readonly<Record<Exclude<PaidEarlybirdPlanId, 'plus' | 'pro'>, string> & { plus?: string; pro?: string }>;

export type GrobleConfig = Readonly<{
    productIds: GrobleItems;
    paymentAddresses: GrobleItems;
    webhookSecret: string;
    webhookPreviousSecret: string | null;
    /** The Cherry store's own webhook signing secret (a separate Groble store posting to the same URL). */
    webhookCherryStoreSecret: string | null;
}>;

type Environment = Readonly<Record<string, string | undefined>>;

function requiredValue(
    env: Environment,
    name: string,
    schema: z.ZodType<string>
): string {
    const parsed = schema.safeParse(env[name]);
    if (!parsed.success) {
        throw new Error(`${name} is missing or invalid.`);
    }
    return parsed.data;
}

function assertDistinct(values: ReadonlyArray<string | undefined>, code: string): void {
    const present = values.filter((value): value is string => value !== undefined);
    if (new Set(present).size !== present.length) {
        throw new Error(code);
    }
}

export function readGrobleConfig(env: Environment = process.env): GrobleConfig {
    const previousSecretValue = env.GROBLE_WEBHOOK_PREVIOUS_SECRET?.trim();
    const previousSecret = previousSecretValue
        ? requiredValue(env, 'GROBLE_WEBHOOK_PREVIOUS_SECRET', secretSchema)
        : null;

    const cherryStoreSecret = env.GROBLE_CHERRY_WEBHOOK_SECRET?.trim()
        ? requiredValue(env, 'GROBLE_CHERRY_WEBHOOK_SECRET', secretSchema)
        : null;

    const basicProductId = requiredValue(env, 'GROBLE_BASIC_PRODUCT_ID', productIdSchema);
    const standardProductId = requiredValue(env, 'GROBLE_STANDARD_PRODUCT_ID', productIdSchema);
    const plusConfigured = Boolean(env.GROBLE_PLUS_PRODUCT_ID?.trim() || env.GROBLE_PLUS_PAYMENT_ADDRESS?.trim());
    const plusProductId = plusConfigured ? requiredValue(env, 'GROBLE_PLUS_PRODUCT_ID', productIdSchema) : undefined;
    const proConfigured = Boolean(env.GROBLE_PRO_PRODUCT_ID?.trim() || env.GROBLE_PRO_PAYMENT_ADDRESS?.trim());
    const proProductId = proConfigured ? requiredValue(env, 'GROBLE_PRO_PRODUCT_ID', productIdSchema) : undefined;
    assertDistinct(
        [basicProductId, standardProductId, plusProductId, proProductId],
        'GROBLE_PRODUCT_IDS_MUST_BE_DISTINCT'
    );
    const basicPaymentAddress = requiredValue(
        env,
        'GROBLE_BASIC_PAYMENT_ADDRESS',
        productIdSchema
    );
    const standardPaymentAddress = requiredValue(
        env,
        'GROBLE_STANDARD_PAYMENT_ADDRESS',
        productIdSchema
    );
    const plusPaymentAddress = plusConfigured ? requiredValue(env, 'GROBLE_PLUS_PAYMENT_ADDRESS', productIdSchema) : undefined;
    const proPaymentAddress = proConfigured ? requiredValue(env, 'GROBLE_PRO_PAYMENT_ADDRESS', productIdSchema) : undefined;
    assertDistinct(
        [basicPaymentAddress, standardPaymentAddress, plusPaymentAddress, proPaymentAddress],
        'GROBLE_PAYMENT_ADDRESSES_MUST_BE_DISTINCT'
    );

    return Object.freeze({
        productIds: Object.freeze({
            basic: basicProductId,
            standard: standardProductId,
            ...(plusProductId ? { plus: plusProductId } : {}),
            ...(proProductId ? { pro: proProductId } : {}),
        }),
        paymentAddresses: Object.freeze({
            basic: basicPaymentAddress,
            standard: standardPaymentAddress,
            ...(plusPaymentAddress ? { plus: plusPaymentAddress } : {}),
            ...(proPaymentAddress ? { pro: proPaymentAddress } : {}),
        }),
        webhookSecret: requiredValue(env, 'GROBLE_WEBHOOK_SECRET', secretSchema),
        webhookPreviousSecret: previousSecret,
        webhookCherryStoreSecret: cherryStoreSecret,
    });
}

export function getGrobleCheckoutUrl(
    planId: PaidEarlybirdPlanId,
    sellerReference: string,
    config: GrobleConfig
): string {
    const parsedReference = parseGrobleSellerReference(sellerReference);
    if (!parsedReference) {
        throw new Error('INVALID_GROBLE_SELLER_REFERENCE');
    }
    const paymentAddress = config.paymentAddresses[planId];
    if (!paymentAddress) throw new Error(`GROBLE_${planId.toUpperCase()}_PAYMENT_ADDRESS missing`);
    const url = new URL(`https://groble.im/payment/${encodeURIComponent(paymentAddress)}`);
    url.searchParams.set('ref', parsedReference);
    return url.toString();
}
