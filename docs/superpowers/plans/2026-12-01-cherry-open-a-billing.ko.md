# 체리 12/1 오픈 Track A: 결제·구독 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans로 이 세션에서 순서대로 구현한다. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 상품 4종(1개월·6개월 × 얼리버드·사전예약)과 구독 카드, 그로블 정기결제 웹훅, 결제 전 동의 3개, 사전예약 번호 연결, 약관·환불 안내, 콘솔의 그로블 수동 환불을 운영에 올린다.

**Architecture:** 판매 규칙(누가 어떤 상품을 살 수 있는지, 금액 확인, 회차 결제 기록·이용 기간)은 모두 SQL RPC 한 곳에서 트랜잭션으로 처리하고, TS는 그로블 이벤트를 파싱해 RPC를 부르는 얇은 층으로 둔다. 기존 RPC는 지우거나 시그니처를 바꾸지 않고 새 이름을 더하며, 정기결제 구독인지는 새 컬럼 `cherry_subscriptions.groble_cycle_months`(그로블이 N개월마다 스스로 갱신)로 가른다. 화면 숫자(월 가격·할인율·하루 금액)는 클라이언트도 쓰는 순수 모듈에서 계산한다.

**Tech Stack:** Next.js 16 App Router, React 19, Supabase(Postgres SECURITY DEFINER RPC), zod, Vitest(PGlite, jsdom).

**Spec:** [설계](../specs/2026-11-29-cherry-open-flow-design.ko.md) 2·4·5·7·7-1절, 3절 5번 / [총괄 계획](2026-12-01-cherry-open-implementation.ko.md) Task 1 / 시안 `design/cherry-open-mockups/04-plan-card.html`, `05-plan-card-reservation.html`, `plan.css` / 그로블 웹훅 문서 `https://www.groble.im/help/guides/webhook-events`.

## Global Constraints

- `CHERRY_LIST_PRICE_KRW = 10000`. 상품: `reservation` 4,900원/1개월/`EkE6Vv`, `reservation_6m` 27,000원/6개월/`KVEWDL`, `earlybird_monthly` 7,900원/1개월/`KEKYDL`, `earlybird_6m` 39,000원/6개월/`VFVdLk`. 사전예약 두 상품은 2027-11-30(KST)까지 사전예약자에게만. `standard`는 할인 기준가로만 두고 판매하지 않는다.
- 월 가격 = 금액 ÷ 개월, 할인율 = round((1 − 월 가격 ÷ 10000) × 100), 하루 약 = round(월 가격 × 12 ÷ 365).
- 카드 버튼은 요금제와 상관없이 "체리 시작하기". 가격 블록에 6개월 총액을 쓰지 않는다. 결제액은 동의 줄("6개월마다 39,000원 자동 결제 · 언제든 해지", "매월 7,900원 자동 결제 · 언제든 해지", 사전예약은 뒤에 " · 혜택가는 2027년 11월 30일까지 시작 가능")에만. '매일 아침' 금지.
- `CHERRY_TERMS_VERSION = 'cherry-2026-12-v1'`, 동의 id `terms`·`privacy`·`restriction`, '모두 동의' 17.5px. `restriction` 문장은 설계 7-1절 인용문 그대로.
- 마이그레이션 시각 `20261201100000`~`20261201199999`. 운영 DB는 더하기만(기존 RPC는 남기고 새 이름). 키·토큰·사용자 UUID를 출력·기록하지 않는다. 실결제·환불·실발송·`sales_enabled` 변경 금지.
- 소유 파일만 고친다(총괄 계획 표의 A 행). 예외 하나는 부모 세션에 알렸다: 웹훅 라우트 `app/api/webhooks/groble/route.ts`에 정기결제 이벤트를 체리 처리로 넘기는 몇 줄. 새 파일: `lib/services/cherry/plan-pricing.ts`, `components/cherry/plan-card.css`, `tests/cherry/billing-pglite.test.ts`, `tests/cherry/plan-card.test.tsx`.
- 다른 트랙과 겹치지 않게, A가 다시 정의하는 SQL 함수 목록은 공유 노트 `track-a-sql-functions.ko.md`에 적어 둔다.

## Review Focus

1. **같은 RENEWAL이 두 번, 또는 INITIAL보다 먼저 옴**: 이벤트 ID와 그로블 결제 ID(`merchantUid`)·회차로 멱등. 먼저 온 RENEWAL은 기록만 하고 구독·결제를 만들지 않는다. → Task 1 PGlite.
2. **사전예약 번호를 남이 먼저 씀**: "이미 사용된 번호예요"만, 누구인지 알 수 없음. 회원·IP 각각 KST 하루 5회, 6번째부터 `limited`. → Task 1 PGlite.
3. **정기결제 구독에 1개월 이용권용 안내가 나감**: 기간 끝에 "연장해 주세요"·"이용권 만료" 알림, `past_due` 전환, 요금 변경 안내가 생기면 안 된다. 첫 목록 저장이 6개월 기간을 1개월로 덮어쓰면 안 된다. → Task 1 PGlite.
4. **사전예약이 아닌 회원이 `reservation_6m`으로 결제 시작**: `offer_unavailable`. 화면 금액과 다르면 `price_changed`. → Task 1 PGlite.
5. **우리 쪽에서 끝낸 정기결제 구독이 그로블에서 계속 청구됨**: 그로블 해지 요청·종료 웹훅을 받기 전까지 콘솔 "그로블 정기결제 해지 필요"에 남는다. 그로블 결제 환불은 토스 자동 환불을 부르지 않는다. → Task 1 PGlite, Task 6.

---

### Task 1: 마이그레이션 A (상품·정기결제·번호 연결)

**Files:**
- Create: `supabase/migrations/20261201100000_cherry_open_billing.sql`
- Test: `tests/cherry/billing-pglite.test.ts`(기존 `service-pglite.test.ts`와 같은 스키마 준비 + 이 마이그레이션)

**Interfaces — Produces (모두 service_role 전용):**
- 컬럼: `cherry_offers.billing_months smallint not null default 1 (1..12)`, `cherry_subscriptions.groble_cycle_months smallint null (1..12)`, `cherry_subscriptions.groble_terminated_at timestamptz null`. `cherry_refunds.reason`에 `target_reported` 허용(E의 영구 차단 환불용).
- 상품 upsert: 위 4종(이름은 설계 2절 표), 사전예약 `ends_at = '2027-12-01 00:00+09'`, 얼리버드 `ends_at`은 정하지 않음(설계 10절 미결). `standard`는 10,000원·`active=false`. 이미 넣은 `groble_product_id`는 건드리지 않는다.
- 테이블 `cherry_reservation_claim_attempts(id, user_id, ip_hash, outcome, created_at)`.
- `cherry_resolve_plan_offers(p_user uuid, p_at timestamptz default now()) returns table(code, name, price_krw, billing_months, audience, groble_payment_address)`: 판매 중·기간 안·`standard` 제외 1/6개월 상품 중, 사전예약 자격(본인 claim이 확정이거나 유효, 아니면 `cherry_reservation_hash_for`로 찾은 예약을 다른 회원이 잡고 있지 않음)이 있고 사전예약 상품이 두 주기를 다 채우면 사전예약 두 개, 아니면 `everyone` 두 개. 주기마다 한 줄.
- `cherry_begin_plan_checkout(p_user, p_target_check, p_terms_version, p_offer_code, p_expected_amount, p_variant default null, p_source default null) returns jsonb`: 6인자 `cherry_begin_checkout`과 같은 검사 순서. 상품은 `cherry_resolve_plan_offers`에서 `p_offer_code`로 찾고 없으면 `offer_unavailable`, 금액이 다르면 `price_changed`. 그로블은 결제창 주소만 필수(상품 ID는 첫 웹훅에서 채움). 토스면 1개월 상품만. 사전예약 상품이면 회원의 claim(번호 연결 포함)을 유지하며 보류.
- `cherry_record_subscription_payment(p_event_id, p_order_ref, p_provider_payment_id, p_product_id, p_amount_krw, p_paid_at, p_billing_reason, p_round, p_next_billing_on date, p_cycle_months, p_buyer_phone default null) returns jsonb {disposition, subscriptionId}`:
  - INITIAL: `ref` 주문에 `cherry_apply_paid`. 주문의 상품 ID가 비었으면 웹훅 값으로 채우고 그 상품 행의 비어 있는 `groble_product_id`도 채운다. 활성화되면 구독·1회차 결제의 기간 = 결제 시각 ~ `nextBillingDate` KST 0시, `groble_cycle_months` 기록, `price_lock_until = null`.
  - RENEWAL: `ref`의 구독에 회차(`p_round`) 결제를 `paid`·`granted`로 더하고 기간을 `nextBillingDate`까지. 구독이 아직 결제 대기면 `renewal_before_initial`(기록만), 같은 회차가 이미 있으면 `duplicate_round`, 금액이 구독 금액과 다르거나 구독이 끝났으면 `review` 결제로만 기록.
  - 공통: 같은 이벤트 `duplicate_event`, 같은 결제 ID `duplicate_payment`, `ref` 없음·못 찾음 `unmatched`.
- `cherry_record_subscription_event(p_event_id, p_event_type, p_order_ref, p_provider_payment_id, p_amount_krw, p_occurred_at, p_final default false) returns jsonb`: `subscription_payment.failed`(최종이면 `past_due`·`payment_failed` + `payment_failed` 알림 대기열, 아니면 기록만), `subscription.cancel_requested`(`cancel_at_period_end = true`), `subscription.terminated`(구독 종료, 대기 확인·열린 주문 정리, `groble_terminated_at`).
- `cherry_record_subscription_refund(p_event_id, p_provider_payment_id, p_amount_krw, p_partial) returns jsonb`: 회차 결제에 환불 기록, 열린 `cherry_refunds`를 `done` + `refund_done` 알림(dedupe `refund:{id}`). 구독은 끝내지 않는다.
- `cherry_claim_reservation_by_phone(p_user, p_phone, p_ip_hash, p_daily_limit default 5) returns jsonb {outcome: claimed|in_use|not_found|limited}`. 연결은 미확정 claim, `locked_until` = 사전예약 상품 판매 종료.
- `cherry_release_reservation_claim(p_phone) returns jsonb {outcome: done|not_claimed|confirmed|not_found}` (콘솔용).
- 다시 정의(`create or replace`, 동작은 정기결제 구독에서만 달라짐): `cherry_apply_check`(첫 목록 저장이 이미 정해진 기간을 덮지 않음), `cherry_enqueue_due`(정기결제 구독은 연장·만료·요금 변경 알림 없음, `cancel_at_period_end`면 기간 끝에 종료, 기간 끝 14일 뒤까지 갱신·종료가 없으면 `payment_lapsed`), `cherry_begin_renewal`(정기결제 구독은 `not_renewable`), `cherry_member_action`(정기결제 구독의 cancel/resume은 `groble_managed`), `cherry_reservation_hash_for`(회원의 claim을 먼저).

- [ ] **Step 1: 실패하는 PGlite 테스트** — 오퍼·결제 시작: 일반 회원 `cherry_resolve_plan_offers` → `[earlybird_monthly 7900 1, earlybird_6m 39000 6]`; 사전예약 회원 → `[reservation 4900 1, reservation_6m 27000 6]`; 일반 회원이 `reservation_6m`으로 결제 시작 → `{outcome:'offer_unavailable'}`; `earlybird_6m`에 4,900 → `price_changed`; `earlybird_6m` 39,000 → `ready`, `grobleAddress === 'VFVdLk'`. 정기결제 웹훅: INITIAL(6개월) → `activated`, `groble_cycle_months = 6`, 기간 끝 = nextBillingDate KST 0시, 상품 ID 채워짐; 첫 목록 적용 뒤에도 기간 그대로; 같은 RENEWAL 두 번 → `renewed` 다음 `duplicate_event`, 기간은 한 번만 늘어남; 다른 이벤트 ID·같은 결제 ID → `duplicate_payment`; RENEWAL이 INITIAL보다 먼저 → `renewal_before_initial`, 구독은 `awaiting_payment`, `granted` 결제 0건; 회차 환불 → 결제 `refunded`, 구독 `active`; 최종 실패 → `past_due`; 해지 요청 → `cancel_at_period_end`; 종료 → `ended`; 기간 끝난 정기결제 구독에 `cherry_enqueue_due` → 상태 유지, `renewal_due`·`subscription_lapsed`·`price_change` 0건; `cherry_member_action(cancel)` → `groble_managed`. 번호 연결: 다른 회원이 확정한 번호 → `in_use`; 명단에 없는 번호 → `not_found`; 연결 성공 → `claimed` 뒤 `cherry_resolve_plan_offers`가 사전예약 두 개; 같은 회원 6번째 → `limited`; 다른 회원·같은 IP 6번째 → `limited`.
- [ ] **Step 2:** `npx vitest run tests/cherry/billing-pglite.test.ts` → 마이그레이션 파일이 없어 FAIL.
- [ ] **Step 3:** 마이그레이션 작성. 다시 정의하는 함수는 최신 정의(`cherry_begin_renewal`은 `20261129140000`, 나머지는 `20261123120000`)를 복사해 필요한 줄만 바꾼다. 새 함수·테이블은 public/anon/authenticated/service_role에서 회수하고 service_role에만 부여.
- [ ] **Step 4:** 같은 테스트 PASS, 기존 `tests/cherry/service-pglite.test.ts` PASS(이 마이그레이션을 싣지 않으므로 그대로).
- [ ] **Step 5:** 커밋.

### Task 2: 가격 계산·상품 조회·결제 시작 API

**Files:**
- Create: `lib/services/cherry/plan-pricing.ts`(클라이언트도 쓰는 순수 모듈), `lib/services/cherry/offers.ts`, `app/api/cherry/reservation-claims/route.ts`
- Modify: `lib/services/cherry/contracts.ts`, `lib/services/cherry/checkout.ts`, `lib/services/cherry/store.ts`, `app/api/cherry/checkout/route.ts`
- Test: `tests/cherry/rules.test.ts`

**Interfaces — Produces:**
- `plan-pricing.ts`: `CHERRY_PLAN_CODES`, `CherryPlanCode`, `CherryPlanTerm = '1m' | '6m'`, `CherryPlanOption`, `CherryPlanOffers`(총괄 계획 그대로), `planPricing(priceKrw, months: 1 | 6)`, `planTermMonths(term)`.
- `offers.ts`: 위를 다시 내보내고 `resolveCherryPlanOffers(userId: string): Promise<CherryPlanOffers | null>`(두 주기가 다 있을 때만, `audience`는 `reservation` | `earlybird`). 서버 전용(`rpc` import)이라 카드 컴포넌트는 `plan-pricing.ts`만 값으로 import한다.
- `contracts.ts`: `CHERRY_TERMS_VERSION = 'cherry-2026-12-v1'`, `CHERRY_LIST_PRICE_KRW = 10000`, `CHERRY_RESTRICTION_TEXT`, `CHERRY_CONSENTS`(terms·privacy·restriction, 각 `label`·`detail`), `checkoutRequestSchema`(`offerCode` 추가, consents `{terms, privacy, restriction}`), `reservationClaimRequestSchema = { phone }`, `CherryCheckoutOutcome`에 `offer_unavailable`.
- `checkout.ts`: `beginCherryCheckout(userId, { targetCheckId, offerCode, expectedAmountKrw }, attribution)` → `cherry_begin_plan_checkout`. 시작 페이지가 아직 쓰는 `resolveCherryOffer`·`CherryOffer`는 Task 4(부모 세션) 전까지 남긴다.
- `POST /api/cherry/reservation-claims` `{ phone }` → 로그인 회원만(401), 번호 형식이 아니면 400, 결과 `{ outcome }`.

- [ ] **Step 1: 실패하는 테스트**(`rules.test.ts`): `planPricing(7900,1)` → `{monthlyKrw:7900,discountPct:21,perDayKrw:260}`, `planPricing(39000,6)` → `{6500,35,214}`, `planPricing(4900,1)` → `{4900,51,161}`, `planPricing(27000,6)` → `{4500,55,148}`.
- [ ] **Step 2:** `npx vitest run tests/cherry/rules.test.ts` → FAIL.
- [ ] **Step 3:** 위 인터페이스 구현.
- [ ] **Step 4:** 테스트 PASS, `npx tsc --noEmit` 오류 0(아직 그대로인 `start-flow.tsx`가 새 동의 목록으로도 컴파일되는지 포함).
- [ ] **Step 5:** 커밋.

### Task 3: 그로블 정기결제 웹훅

**Files:**
- Modify: `lib/services/groble/webhook.ts`(파서 추가만), `lib/services/cherry/groble.ts`, `app/api/webhooks/groble/route.ts`(정기결제 이벤트 전달)
- Test: `tests/cherry/groble.test.ts`, 기존 `tests/commerce/earlybird/groble-webhook-route.test.ts`

**Interfaces — Produces:** `parseGrobleSubscriptionPaymentCompletedEvent`, `parseGrobleSubscriptionPaymentFailedEvent`, `parseGrobleSubscriptionPaymentRefundedEvent`, `parseGrobleSubscriptionLifecycleEvent`, `isGrobleSubscriptionEventType(type)`. 필드: `data.object.{merchantUid, sellerReference?, content.id, pricing.finalAmount, payment.purchasedAt?, subscription.{billingReason, currentRound, nextBillingDate?, billingCycleMonths?}, failure.{attemptNumber, isFinal}, refund.{amount, partialRefund, refundedAt}, cancelRequest.requestedAt, termination.terminatedAt}`. 이벤트 ID는 문서의 멱등 키로 만든다: 실패 `gsub-failed:{merchantUid}:{attemptNumber}`, 환불 `gsub-refund:{merchantUid}:{refundedAt}`, 해지 요청 `gsub-cancel:{ref}:{requestedAt}`, 종료 `gsub-terminated:{merchantUid}:{terminatedAt}`, 결제 완료는 envelope `id`(+ `merchantUid` 유일).

- [ ] **Step 1: 실패하는 테스트**: INITIAL·RENEWAL → `cherry_record_subscription_payment`가 `p_billing_reason`·`p_round`·`p_next_billing_on`·`p_cycle_months`와 함께 불림; `ref`도 없고 체리 상품·결제도 아님 → null; 회차 환불 → `cherry_record_subscription_refund`; 최종 실패 → `cherry_record_subscription_event`(`p_final: true`); 종료 → `p_event_type: 'subscription.terminated'`.
- [ ] **Step 2:** FAIL 확인.
- [ ] **Step 3:** 구현. 라우트는 정기결제 타입이면 체리 처리를 부르고, null이면 지금처럼 `ignored`.
- [ ] **Step 4:** `npx vitest run tests/cherry/groble.test.ts tests/commerce/earlybird/groble-webhook-route.test.ts` PASS.
- [ ] **Step 5:** 커밋.

### Task 4: 구독 카드 컴포넌트

**Files:**
- Create: `components/cherry/plan-card.tsx`, `components/cherry/plan-card.css`(시안 `plan.css`를 `chp-` 접두어로 옮긴 전역 CSS)
- Test: `tests/cherry/plan-card.test.tsx`(jsdom)

**Interfaces:** `CherryPlanCard(props: { offers: CherryPlanOffers; initialTerm: CherryPlanTerm; target: { id: string; username: string; imagePath: string | null }; email: string | null; onOffersChanged: () => void }): JSX.Element`. 대상 칩(`CherryFace` import), 제목(일반 "새 맞팔 알림을 시작할게요" / 사전예약 "사전예약 전용 혜택가로⏎지금 시작할 수 있어요"), 토글(6개월 쪽에 6개월 할인율), 6개월 = 짙은 카드 + 리본("추천" / "사전예약 혜택"), 1개월 = 밝은 카드, 요금제 이름(사전예약은 " · 사전예약 회원가"), 가격 블록, 제공 내용(사전예약은 ★ "앞으로 추가될 기능을 누구보다 먼저 이용" + "사전예약 전용"), "언제든 해지할 수 있어요", 동의, "체리 시작하기", "부가세 포함", 일반 카드에만 번호 연결 링크와 입력. 결제 응답 처리(그로블 이동, 토스 `openTossBilling`, 오류 문구, 휴대폰 번호가 필요하면 카카오 재로그인)는 지금 `start-flow.tsx`와 같은 규칙.

- [ ] **Step 1: 실패하는 테스트**: 얼리버드 6개월 → "월 6,500원"·"35% 할인"·"하루 약 214원"·"6개월마다 39,000원 자동 결제 · 언제든 해지", 가격 블록에 "39,000" 없음, 버튼 "체리 시작하기"는 동의 전 비활성; 1개월로 바꾸면 "월 7,900원"·"21% 할인"·"매월 7,900원 자동 결제"·하루 칩 없음; 사전예약 → 제목·"55% 할인"·"하루 약 148원"·"혜택가는 2027년 11월 30일까지 시작 가능", 번호 연결 링크 없음; 모두 동의 뒤 클릭 → `/api/cherry/checkout`에 `{ offerCode:'earlybird_6m', expectedAmountKrw:39000, termsVersion:'cherry-2026-12-v1', consents:{terms:true,privacy:true,restriction:true} }`; 번호 연결 `in_use` → "이미 사용된 번호예요", `claimed` → `onOffersChanged` 호출; 화면에 "매일 아침" 없음.
- [ ] **Step 2:** FAIL 확인.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** PASS, eslint 통과.
- [ ] **Step 5:** 커밋.

### Task 5: 약관·환불 안내

**Files:** Modify `app/terms/page.tsx`, `app/cherry/refund/page.tsx`

- [ ] **Step 1:** 약관에 제17조(체리 정기 구독 특칙)를 `[시행일 시행]` 표시와 함께 더한다: 서비스 내용과 알림 수신 포함, 1개월·6개월 자동 결제와 이용 기간, 해지, 환불(24시간 전액, 비공개·확인 불가·영구 차단 시 남은 기간 일할), 이용 제한(7-1절과 같은 뜻), 신고 시 본인 확인 전 일시 중단과 영구 차단·해제·신고 내용 비공개, 사전예약 혜택 조건(설계 7절 목록 그대로). 개정 이력(공고·시행일, 사유)을 기존 이력 아래에 추가. 기존 조항·이력은 그대로.
- [ ] **Step 2:** `/cherry/refund`를 정기결제·6개월·일할 환불·사전예약 조건에 맞게 다시 쓴다(옛 `price` 동의 항목 의존 제거).
- [ ] **Step 3:** 타입체크, 커밋.

### Task 6: 콘솔의 그로블 환불·해지 필요·예약 연결 풀기

**Files:** Modify `lib/services/cherry/admin.ts`, `lib/services/cherry/billing.ts`, `app/admin/console/cherry-service-console.tsx`

- [ ] **Step 1:** 환불 목록에 결제사·대상·사유 한국어(`target_reported` → "신고 영구 차단" 등)·일할 금액. 그로블 건은 "그로블에서 N원 환불하고 정기결제도 해지한 뒤 완료로 표시" 안내와 '완료로 표시'만. `refund_approve`는 그로블 결제면 토스를 부르지 않고 `groble_manual`.
- [ ] **Step 2:** "그로블 정기결제 해지 필요" 카드: 우리 쪽에서 끝났지만(`ended`) 그로블 해지 요청·종료를 받지 못한 정기결제 구독, 동작 `groble_cancel_done`(수동 확인). 요금표에 주기(1·6개월)와 결제창 주소 표시.
- [ ] **Step 3:** "사전예약 연결 풀기"(번호 입력 → `cherry_release_reservation_claim`, 감사 기록에 번호를 남기지 않음).
- [ ] **Step 4:** 타입체크·eslint, 커밋.

### Task 7: 검증·리뷰·운영 적용·PR

- [ ] `npx vitest run tests/cherry tests/commerce/earlybird/groble-webhook-route.test.ts`, `npx tsc --noEmit`, 바뀐 파일 eslint.
- [ ] 새 subagent에 diff 독립 리뷰 → 지적 반영.
- [ ] 운영: 격리 workdir로 `20261201100000_cherry_open_billing.sql`만 dry-run → allowlist 확인 → 적용 → 원격 history와 상품 4종 확인. 적용 전 `migration list`로 다른 세션 작업 확인.
- [ ] PR(base `main`, 설명 끝 "파이프라인 맵: 변경 없음(체리 전용 변경)"과 Claude Code 표기) → CI → squash 병합(PR #756이 main에 없으면 병합하지 않고 부모 세션에 알림).
