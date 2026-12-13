# 결제 후 대상 비공개 전환 환불 대기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 결제 후 재조회에서 대상이 비공개·없는 계정이면 주문을 즉시 `refund_pending`으로 바꾸고, 운영자 환불 알림과 유저 안내 화면을 띄운다. 별도 PR로 Sentry R(`Load failed` 전역 오류 화면)을 고친다.

**Architecture:** 전환은 기존 TS 호출부가 이미 부르는 `mark_earlybird_fulfillment_manual_review` 안에서 원자적으로 한다(migration 적용 즉시 동작). 알림은 기존 유료 알림 outbox에 후보만 넓히고 TS 문구를 바꾼다. 유저 화면은 새 service_role 읽기 함수로 사유를 DTO에 싣는다.

**Tech Stack:** Supabase Postgres(plpgsql), Next.js 16 App Router, React 19, Vitest(jsdom·PGlite)

**Spec:** `docs/superpowers/specs/2026-12-13-target-private-refund-pending-design.md`

## Global Constraints

- 유저 제목 문구(비공개): `입력해주신 계정이 비공개 계정으로 전환돼서 분석이 불가능합니다`
- 유저 제목 문구(없는 계정): `입력해주신 계정을 찾을 수 없어 분석이 불가능합니다`
- 환불 처리 중 본문: `결제 금액은 전액 환불해 드려요. 환불이 끝나면 이 화면에 환불 완료로 표시돼요.` / 환불 완료 본문: `결제 금액은 전액 환불됐어요.`
- 전환 대상 preflight 코드: `ANALYSIS_V2_TARGET_PRIVATE` → 이행 코드 `TARGET_PRIVATE`, `ANALYSIS_V2_TARGET_NOT_FOUND` → `TARGET_NOT_FOUND`. 그 외(특히 `ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE`)와 실결제액 0원은 기존 `TARGET_UNAVAILABLE` 수동 검토 유지.
- 알림·로그에 구매자 정보·대상 계정·URL·사용자 ID를 넣지 않는다. 운영 DB에는 migration 머지·승인 전까지 아무것도 적용하지 않는다.
- `app/page.tsx` 마케팅 카피는 건드리지 않는다. 파일 편집은 NFD 경로 문제로 셸 상대 경로로 한다.

## Review Focus

1. Apify 3회 실패(`ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE`) 주문 → 환불로 가면 안 된다(기존 provider 복구 RPC가 `TARGET_UNAVAILABLE`을 요구). Task 1 테스트로 고정.
2. 0원 쿠폰 주문 → 환불 안내 없이 기존 수동 검토. Task 1 테스트로 고정.
3. 그로블 환불이 먼저 와서 이미 `refunded`인 주문에 manual review가 늦게 도착 → 기존 함수처럼 이행 상태 조건으로만 판단하고 주문 상태는 건드리지 않는다(`paid`일 때만 전환). Task 1 테스트로 고정.
4. 사유 읽기 RPC 실패·미배포(migration 전 Vercel 배포) → DTO에 사유 없음, 기존 '환불 처리 중' 카드(fail-open). Task 3 테스트로 고정.
5. 네트워크 오류 자동 새로고침 무한 반복 → 같은 주소 30초 안 두 번째는 새로고침하지 않고 버튼 화면. Task 5 테스트로 고정.

---

### Task 1: DB migration — 즉시 환불 대기 전환·알림 후보·사유 읽기

**Files:**
- Create: `supabase/migrations/20261213090000_target_private_refund_pending.sql`
- Test: `tests/commerce/earlybird/target-private-refund-pending-pglite.test.ts`

**Interfaces:**
- Produces: `public.mark_earlybird_fulfillment_manual_review(p_order_id uuid, p_error_code text) RETURNS text`(시그니처·반환값 `'manual_review'` 불변), `public.paid_analysis_alert_candidates_v1()`(반환형 불변), `public.load_earlybird_target_refund_reason_v1(p_order_id uuid) RETURNS text`(`'TARGET_PRIVATE'|'TARGET_NOT_FOUND'|NULL`, service_role 전용, `STABLE SECURITY DEFINER SET search_path=''`).

- [ ] **Step 1: PGlite 테스트 작성** — 최소 스키마(`earlybird_orders`, `earlybird_fulfillments`(운영 CHECK 포함), `analysis_preflights`, `paid_order_holds`, 역할 3개)를 만들고 운영 함수 원본(현재 `mark_earlybird_fulfillment_manual_review`, `paid_analysis_alert_candidates_v1`)이 아니라 새 migration을 적용한 뒤:
  - `moves a paid order whose fresh admission found a private target to refund_pending` — 결과 `'manual_review'`, 이행 `manual_review`/`TARGET_PRIVATE`, 주문 `refund_pending`, `load_earlybird_target_refund_reason_v1` = `'TARGET_PRIVATE'`, 알림 후보에 `(order_id, 'manual_review', manual_review_at)` 포함.
  - `records a missing target as TARGET_NOT_FOUND` — 같은 흐름, `ANALYSIS_V2_TARGET_NOT_FOUND`.
  - `keeps a provider outage in TARGET_UNAVAILABLE manual review` — `ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE` → 주문 `paid`, 코드 `TARGET_UNAVAILABLE`, 사유 NULL.
  - `keeps a zero-KRW coupon order in manual review` — 실결제액 0 → 주문 `paid`, `TARGET_UNAVAILABLE`.
  - `leaves an already refunded order alone` — 주문 `refunded` → 이행은 기존처럼 `TARGET_UNAVAILABLE` 수동 검토, 주문 상태 불변.
  - `keeps other manual review codes unchanged` — `PLAN_NOT_ALLOWED` → 주문 `paid`.
  - `drops the alert candidate once the refund lands` — 주문을 `refunded`로 바꾸면 후보에서 빠진다.
- [ ] **Step 2: 실행해 실패 확인** — `npm test -- tests/commerce/earlybird/target-private-refund-pending-pglite.test.ts` → migration 파일 없음으로 FAIL.
- [ ] **Step 3: migration 작성** — 기존 함수 본문(검증 목록·UPDATE 조건)을 그대로 두고 `TARGET_UNAVAILABLE`일 때만: 주문 `FOR UPDATE` → preflight 읽기 → 조건 충족 시 이행 코드를 `TARGET_PRIVATE`/`TARGET_NOT_FOUND`로 기록하고 주문 `status='refund_pending', updated_at=clock_timestamp()`. 이행 UPDATE가 0행이면 기존처럼 `EARLYBIRD_FULFILLMENT_STATE_INVALID`. 후보 함수는 `o.status IN ('paid','analysis_in_progress')` 조건을 `OR (o.status='refund_pending' AND f.status='manual_review' AND f.last_error_code IN ('TARGET_PRIVATE','TARGET_NOT_FOUND'))`로 넓힌다(2일 창·hold 규칙 유지). 새 읽기 함수는 `REVOKE ALL ... FROM PUBLIC, anon, authenticated` 후 `GRANT EXECUTE ... TO service_role`, `COMMENT` 추가.
- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 → PASS.
- [ ] **Step 5: 커밋** — `결제 후 대상 비공개·없는 계정 주문을 환불 대기로 전환`

### Task 2: 운영자 환불 알림 문구

**Files:**
- Modify: `lib/services/analysis/paid-analysis-alerts.ts` (`buildPaidAnalysisAlertPayload`, `FULFILLMENT_STATES`)
- Test: `tests/analysis/execution/paid-analysis-alerts.test.ts`

**Interfaces:**
- Consumes: claim 행의 `last_error_code` = `'TARGET_PRIVATE' | 'TARGET_NOT_FOUND'`(Task 1).

- [ ] **Step 1: 테스트 추가** — `asks the operator to refund a paid order whose target turned private`: `kind:'manual_review'`, `last_error_code:'TARGET_PRIVATE'` → 제목 `💸 대상 계정이 비공개로 바뀌어 환불이 필요해요`, 필드 `할 일` = `구매자 화면에 이미 전액 환불 안내가 나갔어요. 콘솔에서 주문 확인 → 그로블 판매 관리에서 전액 환불`, `현재 상태` = `환불 대기`, 대상 계정·URL 없음, 긴급 태그 없음. `TARGET_NOT_FOUND`는 제목 `💸 대상 계정을 찾을 수 없어 환불이 필요해요`.
- [ ] **Step 2: 실패 확인** — `npm test -- tests/analysis/execution/paid-analysis-alerts.test.ts` → FAIL.
- [ ] **Step 3: 구현** — 환불 코드면 위 제목·`할 일` 필드, 색 `0x5865F2`, 상태 `환불 대기`. 나머지 수동 검토·지연 알림은 그대로.
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS.
- [ ] **Step 5: 커밋** — `비공개 전환 주문에 환불 필요 알림 문구`

### Task 3: 유저 안내 화면

**Files:**
- Modify: `lib/services/earlybird/order-status.ts` (DTO `targetUnavailable?: 'private' | 'not_found'`)
- Modify: `app/earlybird/earlybird-status.tsx` (전용 카드)
- Test: `tests/commerce/earlybird/order-status-route.test.ts`, `tests/commerce/earlybird/earlybird-status.test.ts`

**Interfaces:**
- Consumes: `load_earlybird_target_refund_reason_v1`(Task 1).
- Produces: `EarlybirdOrderStatusDto.targetUnavailable?: 'private' | 'not_found'` — 주문 `refund_pending`/`refunded`이고 RPC가 코드를 돌려줄 때만 존재.

- [ ] **Step 1: 테스트 추가**
  - route: `explains a refund for a target that turned private` — RPC가 `'TARGET_PRIVATE'` → DTO `targetUnavailable: 'private'`, `systemStatus: 'refund_pending'`. `keeps the generic refund card when the reason cannot be read` — RPC 오류 → 필드 없음.
  - UI: `tells the buyer the target turned private and the payment is being refunded` — 제목·환불 처리 중 본문(Global Constraints 문구), `다른 계정 확인하기` 링크 `/`, `이메일 알림 받기` 없음. `says the refund is done once refunded` — `refunded` → 환불 완료 본문. `explains a missing target` — `not_found` 제목.
- [ ] **Step 2: 실패 확인** — `npm test -- tests/commerce/earlybird/order-status-route.test.ts tests/commerce/earlybird/earlybird-status.test.ts` → FAIL.
- [ ] **Step 3: 구현** — order-status: `refund_pending`/`refunded`일 때만 RPC 호출, 오류·예외·알 수 없는 값은 무시. UI: `targetUnavailable`이면 기존 `CaseCard`·`Eyebrow`(`분석 불가`)·`PrimaryButton`/`Link`로 카드를 그리고 다른 분기보다 먼저 반환.
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS.
- [ ] **Step 5: 커밋** — `비공개 전환 주문에 분석 불가·환불 안내 화면`

### Task 4: 파이프라인 맵·운영 문서

**Files:**
- Modify: `lib/services/admin/pipeline-map.ts` (`admission.failure`)
- Modify: `docs/groble-earlybird-operations.md` (수동 검토 절, 정책 문구 절)
- Test: `tests/operations/pipeline-map.test.ts`

- [ ] **Step 1: 문구 추가** — 실행 승인 실패 처리에 "결제 후 재확인에서 대상이 비공개·없는 계정이면 주문을 환불 대기로 바꾸고 운영자에게 환불 알림을 보냅니다. 환불은 그로블에서 직접 합니다." 운영 문서에 같은 분기와 "2026-12-13 사용자 요청으로 비공개 전환 안내·전액 환불 문구를 앱에 추가함" 예외 기록.
- [ ] **Step 2: 확인** — `npm test -- tests/operations/pipeline-map.test.ts` → PASS.
- [ ] **Step 3: 커밋** — `파이프라인 맵과 운영 문서에 환불 대기 분기 기록`
- [ ] **Step 4: 전체 확인** — `npx tsc --noEmit --pretty false` 무오류, Task 1~3 테스트 재실행 PASS. PR(`codex/target-private-refund-pending`) 생성, 설명에 파이프라인 맵 점검 결과 한 줄.

### Task 5 (별도 PR `codex/global-error-network-reload`): Sentry R

**Files:**
- Modify: `app/global-error.tsx`
- Create: `lib/observability/transient-network-error.ts`
- Test: `tests/ui/global-error.test.tsx`

**Interfaces:**
- Produces: `isTransientNetworkError(error: unknown): boolean` — `TypeError`이고 `digest` 없음, 메시지가 `Load failed`·`Failed to fetch`·`NetworkError when attempting to fetch resource.` 중 하나. `claimNetworkReload(storage: Pick<Storage,'getItem'|'setItem'> | undefined, path: string, now: number): boolean` — 같은 path 30초 안 두 번째는 false, storage 없으면 false.

- [ ] **Step 1: 테스트 작성** — `reloads once on a dropped navigation fetch and does not report it`(Sentry 미호출·`location.reload` 1회), `shows a retry button instead of reloading twice within 30 seconds`, `reports other errors and offers a retry button`.
- [ ] **Step 2: 실패 확인** — `npm test -- tests/ui/global-error.test.tsx` → FAIL.
- [ ] **Step 3: 구현** — `useEffect`에서 분기, 화면에 `다시 시도`(새로고침) 버튼.
- [ ] **Step 4: 통과 확인·타입체크** — 같은 명령 PASS, `npx tsc --noEmit --pretty false`.
- [ ] **Step 5: 커밋·PR** — `네트워크 끊김 전역 오류 화면을 한 번 새로고침으로 복구`
