# 결제 후 대상 비공개 전환: 자동 환불 대기 + 유저 안내 (+ Sentry R `Load failed`)

작성 2026-12-13 · 2026-12-13 사용자 승인(재확인 없이 즉시 환불 대기) · 한국어 원본

## 배경과 이유

- 2026-12-13 06:06 결제된 Basic 주문 `5a842175`는 결제 직후 대상 재조회(06:06:36)에서 Apify가 **비공개**로 응답해 실행 승인이 막혔다(`ANALYSIS_V2_TARGET_PRIVATE`). 06:02 사전 점검에서는 공개였다.
- 주문은 `paid`에 남고 이행만 `manual_review(TARGET_UNAVAILABLE)`로 멈췄다. 콘솔 목록은 이를 '분석 대기'로, 유저 화면은 "판독 상태를 확인하고 있어요 · 고객센터 문의"로 보여 줬다. 운영자가 직접 안내하고 그로블에서 환불했다.
- 최근 30일 유료 주문 227건 중 7건이 같은 이유로 막혔고 7건 모두 결국 환불됐다(6건은 12-03).
- 사용자 요청: 비공개 계정이면 바로 자동 환불 처리, 유저 화면에 "입력해주신 계정이 비공개 계정으로 전환돼서 분석이 불가능합니다"를 띄운다.

## 확인된 제약

- **그로블에는 판매자 환불 API가 없다.** 공식 가이드(웹훅·웹훅 이벤트·결제창)는 들어오는 웹훅(`payment.completed`, `payment.cancel_requested`, `payment.refunded`)만 문서화한다. 환불 클릭은 그로블 판매자 화면에서 사람이 해야 한다.
- 환불이 끝나면 기존 `payment.refunded` 웹훅 → `finalize_earlybird_groble_refund`가 `paid`·`refund_pending` 주문을 `refunded`로 닫는다(이번 건도 그렇게 닫힘).
- `docs/groble-earlybird-operations.md`의 "정책 문구" 절은 앱에 새 취소·환불 안내를 넣지 않는다고 정한다. 이번 화면 문구는 사용자가 직접 요청한 예외로 이 문서에 기록한다.

## 접근 방식 (사용자가 1번 선택)

1. **자동 '환불 처리 중' 전환 + 운영자 알림 + 유저 안내 (선택)** — 판정 즉시 주문을 `refund_pending`으로 옮기고 유저에게 사유를 보여 주며, 운영자에게 환불 필요 알림을 보낸다. 환불 클릭 한 번만 사람이 한다.
2. 그로블 판매자 화면 브라우저 자동화 — 완전 자동이지만 판매자 계정 자격증명을 서버에 둬야 하고 화면·2단계 인증 변화에 깨진다. 제외.

## 목표 / 비목표 / 실패로 보는 것

- 목표: 결제 후 재조회에서 대상이 **비공개 또는 없는 계정**이면 (1) 주문이 바로 `refund_pending`이 되고 (2) 유저 화면에 사유와 환불 안내가 뜨고 (3) 운영자에게 '환불 필요' 알림이 가고 (4) 그로블 환불 뒤 웹훅이 '환불 완료'로 닫는다.
- 비목표: 그로블 환불 자동 실행, 결제 전 재확인 강화, 알림톡·이메일 발송.
- 실패로 보는 것: Apify 장애(3회 실패 `ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE`)처럼 우리 쪽 문제를 환불로 보내는 것. 0원 쿠폰 주문에 환불 안내를 띄우는 것. 이미 분석이 시작된 주문을 건드리는 것.

## 재확인 없이 바로 환불 대기로 넘긴다 (2026-12-13 사용자 결정)

- 실행 승인은 승인 세대마다 Apify 실행 하나를 고정해 재개한다. 같은 세대에서 다시 읽으면 같은 결과가 나온다.
- 진짜 재확인은 새 승인 세대를 만들어야 하는데, 이는 결제 후 실행 승인 DB 함수(claim·rebind)를 고쳐야 해서 가장 민감한 유료 경로의 위험이 크다.
- 사용자 결정: 유저가 1~2분 기다릴 수 없으므로 재확인 대기 없이 판정 즉시 환불 대기로 넘긴다. 바로 다시 읽는 방식도 같은 세대의 같은 Apify 결과를 다시 읽을 뿐이라 쓰지 않는다.
- 환불은 어차피 사람이 그로블에서 누른다. ~~공개로 보이면 운영자가 환불하지 않고 기존 수동 절차로 처리한다.~~ (2026-12-13 최종 리뷰 반영) 전환 시점에 구매자 화면에 이미 전액 환불 안내가 나가고, `refund_pending`을 `paid`로 되돌리는 경로(보류·provider 복구 RPC)가 없으므로 인스타그램에서 공개로 보여도 환불한다. 다시 분석을 원하는 구매자는 새로 결제한다.

## 설계

### DB (migration 하나, 적용 즉시 동작)

- `mark_earlybird_fulfillment_manual_review(p_order_id, p_error_code)`를 교체한다. 반환값(`'manual_review'`)과 TS 호출부는 그대로다.
  - `p_error_code = 'TARGET_UNAVAILABLE'`이고 아래를 모두 만족하면 같은 트랜잭션에서 이행을 `manual_review`(오류 코드 `TARGET_PRIVATE` 또는 `TARGET_NOT_FOUND`)로, 주문을 `refund_pending`으로 바꾼다.
    - 주문 `paid`, 결제 증거 유효(판매자 참조 확인·payment ID·상품 일치·`0 < 실결제액 ≤ 예상액`)
    - 이행 `admission_pending`/`retryable_failure`, 요청 없음, 운영자 승인 시각 있음(기존 조건)
    - 주문의 preflight가 `admission_status = 'blocked'`이고 `admission_error_code`가 `ANALYSIS_V2_TARGET_PRIVATE` 또는 `ANALYSIS_V2_TARGET_NOT_FOUND`
  - 그 밖의 경우(Apify 3회 실패, 0원 주문 등)는 지금과 똑같이 `TARGET_UNAVAILABLE` 수동 검토다. 기존 provider 장애 복구 RPC 조건도 그대로 유지된다.
  - 잠금 순서는 기존 규칙(주문 → 이행 → preflight)을 따른다.
- `paid_analysis_alert_candidates_v1()`: 위 경로로 `refund_pending`이 된 주문(이행 `manual_review` + `TARGET_PRIVATE`/`TARGET_NOT_FOUND`)도 2일 안의 `manual_review` 알림 후보로 넣는다. outbox 종류·CHECK·claim 함수는 바꾸지 않는다. 환불 완료로 닫히면 아직 안 보낸 알림은 기존 규칙대로 `superseded`가 된다.
- 새 읽기 함수 `load_earlybird_target_refund_reason_v1(p_order_id)`(service_role 전용): 이행 오류 코드가 `TARGET_PRIVATE`/`TARGET_NOT_FOUND`이고 주문이 `refund_pending`/`refunded`일 때 그 코드를, 아니면 NULL을 돌려준다.

### 운영자 알림 (`lib/services/analysis/paid-analysis-alerts.ts`)

- 오류 코드가 `TARGET_PRIVATE`/`TARGET_NOT_FOUND`면 제목을 "💸 대상 계정이 비공개로 바뀌어(없는 계정이어서) 환불이 필요해요"로 바꾸고, "할 일: 인스타그램에서 비공개 여부 확인 → 콘솔에서 주문 확인 → 그로블 판매 관리에서 전액 환불" 필드를 붙인다. 구매자 정보·대상 계정·URL은 넣지 않는 기존 규칙을 지킨다.
- 이 문구는 유료 워커 재배포 뒤에 반영된다. 그 전에는 기존 워커가 "수동 검토 · 오류 코드 TARGET_PRIVATE · 분석 대상 접근 불가"로 보낸다.

### 유저 화면

- `lib/services/earlybird/order-status.ts`: 주문이 `refund_pending`/`refunded`이면 새 읽기 함수로 사유를 읽어 DTO에 `targetUnavailable: 'private' | 'not_found'`를 싣는다. 읽기 실패는 사유 없음으로 처리한다(fail-open, 기존 카드).
- `app/earlybird/earlybird-status.tsx`: 사유가 있으면 전용 카드를 띄운다.
  - 비공개 · 환불 처리 중: **"입력해주신 계정이 비공개 계정으로 전환돼서 분석이 불가능합니다"** / "결제 금액은 전액 환불해 드려요. 환불이 끝나면 이 화면에 환불 완료로 표시돼요."
  - 비공개 · 환불 완료: 같은 제목 / "결제 금액은 전액 환불됐어요."
  - 없는 계정: "입력해주신 계정을 찾을 수 없어 분석이 불가능합니다" + 같은 환불 문구
  - 버튼: "다른 계정 확인하기" → `/`
  - '이메일 알림 받기' 버튼은 이 카드에서 숨긴다.
- 콘솔은 `refund_pending`을 이미 '환불 대기 · 환불 처리가 남아 있습니다'(주의 표시)로 보여 주므로 바꾸지 않는다.

### 문서·맵

- `lib/services/admin/pipeline-map.ts` 실행 승인 노드의 실패 처리 문구에 이 분기를 추가하고 `tests/operations/pipeline-map.test.ts`를 실행한다.
- `docs/groble-earlybird-operations.md`: 수동 검토 절과 "정책 문구" 절에 이 예외를 기록한다.

### 검증

- 타입체크, `tests/analysis/execution/paid-analysis-alerts.test.ts`, 주문 상태·얼리버드 화면 관련 기존 검사.
- SQL은 PGlite 검사 기반이 있으면 전환/비전환(Apify 3회 실패·0원·이미 요청 있음) 케이스를 추가한다.
- 운영 반영 순서(사용자 승인 뒤): ① migration 단독 적용(격리 workdir·dry-run·allowlist) ② Vercel 프로덕션 배포 ③ 다음 유료 워커 배포 때 알림 문구 반영.

## Sentry R (`AI-BARAM-DETECTOR-R`, 별도 PR)

- 12-13 06:11 KST, 같은 주문의 구매자가 0.1~0.5초 간격으로 뒤로/앞으로 이동하던 중 `/earlybird` 화면 데이터(RSC) 스트림이 Safari에서 끊겼다(`TypeError: Load failed`, 스택 없음).
- 앱에 `app/error.tsx`가 없어 이 오류를 `app/global-error.tsx`가 받았다. 유저에게는 버튼 없는 "문제가 발생했습니다. 잠시 후 다시 시도해 주세요." 화면이 떴고, 같은 컴포넌트가 Sentry로 보고했다.
- 수정(`app/global-error.tsx`만):
  - 스택·digest 없는 네트워크 fetch 실패(`Load failed`·`Failed to fetch`·`NetworkError when attempting to fetch resource.`)면 현재 주소를 한 번 새로고침한다. sessionStorage로 같은 주소 30초에 한 번만 해서 무한 새로고침을 막는다. Next.js가 RSC 요청 자체가 실패했을 때 하는 브라우저 이동 폴백과 같은 처리다.
  - 이런 오류는 Sentry에 보내지 않는다. 단, 같은 주소에서 30초 안에 다시 나면(새로고침으로도 안 나음) 보고한다(2026-12-13 최종 리뷰 반영).
  - 그 밖의 오류는 지금처럼 보고하고, 화면에 "다시 시도" 버튼(새로고침)을 추가한다.
- 배포 뒤 Sentry 이슈 R의 해결 처리는 사용자 확인 후 한다.

## 빌더에게 남긴 것

- 카드 디자인 세부(기존 `CaseCard`·`Eyebrow`·`PrimaryButton` 재사용)와 테스트 배치.
