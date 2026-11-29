# Earlybird automatic fulfillment

The production source of truth is [Analysis V2 production operations](./analysis-v2-production-operations.md). This runbook defines the narrower payment-to-analysis admission and rollback boundary.

## Launch contract

Automatic fulfillment is admitted by the signed Groble `payment.completed` webhook, not by a historical database sweep.

- `EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED` is a Vercel-only admission switch. Existing manual disclosures continue through concierge handling.
- When the switch is `true`, `EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE` must be a fixed RFC3339 instant. Only a payment whose signed `paidAt` is at or after that instant is eligible.
- New automatic orders use `earlybird-auto-email-v4`. Public checkout requires `NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT=true`. With public checkout and shared webhook admission disabled, `EARLYBIRD_AUTO_CHECKOUT_PILOT_SHA256` permits the approved Plus buyer and preflight to use automatic checkout. Its value is the SHA-256 digest of `userId:preflightId`. The pilot admits only the matching signed v4 payment at or after the configured cutoff. Remove the digest to close the pilot.
- The buyer must submit the displayed disclosure version. A version change returns 409 and requires a second confirmation before an order can be created.
- The v4 signed payment and encrypted checkout address commit together. An address capture failure leaves the payment delivery retryable. The existing manual and legacy automatic contracts retain their checkout behavior.
- A reference-verified v4 coupon checkout with a signed final amount of zero follows the same fulfillment and result email path. It does not create a payment Discord notification or positive-payment evidence.
- An eligible order is finalized first, bound durably to the `secondary` Apify credential slot, and then admitted. Request creation remains in the existing fulfillment advance/recovery path.
- Signed payments before the cutoff are still finalized and notified, but remain `awaiting_operator` for concierge handling.
- Duplicate webhook deliveries apply the same original `paidAt` cutoff. They cannot make an older payment newly eligible.

The canonical Cloud Run worker must use:

```dotenv
EARLYBIRD_AUTOMATIC_FULFILLMENT_ENABLED=false
ANALYSIS_V2_RECOVERY_ENABLED=true
```

The first setting prevents the independent recovery sweep from admitting historical `awaiting_operator` rows outside the webhook cutoff. Recovery remains enabled so webhook-admitted `admission_pending` and `retryable_failure` rows continue to drain.

Manual concierge fulfillment remains available throughout. Its operator-selected immutable token slot is not rewritten by the webhook path.

## Token boundary

- New preflights select deterministically from `primary`, `quinary`, and `senary` through `PREFLIGHT_APIFY_API_TOKEN_SLOTS=primary,quinary,senary`.
- Existing preflight provider runs always resume their stored slot, including historical `tenth` rows.
- Formal paid `apify_v1` work uses the order-scoped `secondary` slot. It does not rotate or fall back to a preflight credential.
- Keep existing secret references while durable old runs can still reference them. A token being excluded from new selection is not permission to delete its secret.

## Rollout

1. Deploy the database migration before application or worker code that calls its new RPC.
2. Deploy Vercel with webhook auto-admission disabled.
3. Deploy the canonical worker with recovery enabled, historical automatic admission disabled, and the exact preflight token pool configured.
4. Confirm the single-seat production capacity evidence. Set the shared Basic, Standard, and Plus capacity to one with the matching validation reference.
5. Configure the production Resend sender and tracking. Supply the same result-email encryption key to Vercel and the paid worker through their secret stores. Verify the production rollout with public automatic checkout disabled.
6. Set the cutoff, arm the exact Plus checkout pilot, and confirm its v4 order before approving the single live Groble checkout. Verify the matching signed completion, the `secondary` credential binding, one request and bootstrap job, owner publication, and the same result email's delivery, open, and click events. Record whether the pilot used a coupon and its actual final amount.
7. Enable public automatic checkout and remove the pilot digest only after acceptance.

Do not move the cutoff backward during the rollout. Do not change paid-order state as a deployment control.

## Rollback

Disable public automatic checkout and remove the pilot digest to return new checkout offers to concierge handling. Keep the verified webhook and recipient path available for already-issued v4 checkouts. When emergency rollback also requires pausing admission, disable `EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED` and monitor outstanding signed v4 deliveries for retry.

Keep `ANALYSIS_V2_RECOVERY_ENABLED=true` until already admitted work drains. If the worker itself is unsafe, disable only the worker/dispatch gate after recording aggregate queue state; do not mutate payment status or delete provider-run evidence.

After rollback, verify that no new post-disable fulfillment moved from `awaiting_operator`, while existing durable admissions either completed or remain recoverable.
