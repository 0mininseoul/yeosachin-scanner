# 체리 오픈 Track E: 결제 후 화면·신고 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans로 이 세션이 직접 구현한다(설계는 사용자 승인됨, 검토 대기 없음). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 대상자 신고 한 번으로 그 대상의 모든 구독에서 수집·대기 알림·리포트·이미지를 즉시 막고(본인 확인 → 영구 차단·일할 환불, 해제 → 재개), 결제 직후부터 첫 알림까지의 화면(시안 06·07·08)을 만든다.

**Architecture:** 차단 판단은 DB 한 곳(`cherry_target_suspended`)에 두고, 신고 접수 RPC가 한 트랜잭션에서 구독을 `paused`(사유 `target_reported`)로 바꾸며 이전 상태를 `cherry_target_holds`에 남긴다. 발송 직전·리포트·이미지·워커 수집·리포트 상세 수집은 `isCherryTargetSuspended`로 다시 확인한다. 맞팔 계정 리포트는 구독 ID 주소 하나를 `cherry_relations`에서 매번 읽어 그린다.

**Tech Stack:** Next.js 16 App Router, React 19, Supabase SECURITY DEFINER RPC, PGlite + Vitest.

**Spec:** [설계 3-1절·7-1절](../specs/2026-11-29-cherry-open-flow-design.ko.md), [총괄 계획 Task 3](2026-12-01-cherry-open-implementation.ko.md), 시안 `design/cherry-open-mockups/06-after-payment.html`·`07-mutual-report.html`·`08-alimtalk.html`.

## Global Constraints

- 고치는 파일은 총괄 계획 표의 E 행과 새 파일뿐. `admin.ts`·`cherry-service-console.tsx`·`contracts.ts`·`checkout.ts`·`store.ts`(A), `ai-summary.ts`·`target-checks.ts`(B), `start-flow.tsx`(부모)는 import만 한다. `app/cherry/layout.tsx`(소유자 없음)에는 푸터 한 줄만 더한다. `app/cherry/cherry.css`는 건드리지 않고 새 CSS 파일을 쓴다.
- 마이그레이션은 `20261201300000_cherry_target_reports.sql` 하나. 더하기만 한다(새 테이블·함수, check 제약은 지금 값에 새 값을 더해서만 다시 만든다).
- A가 `create or replace`로 바꾸는 `cherry_apply_check`·`cherry_enqueue_due`·`cherry_begin_renewal`·`cherry_member_action`·`cherry_reservation_hash_for`는 다시 정의하지 않는다.
- 신고 일시 중단은 구독 `status = 'paused'`, `status_reason = 'target_reported'`. 이전 상태는 `cherry_target_holds`에 둔다.
- 신고로 막는 알림 종류는 결과를 담은 `new_mutual`·`baseline_ready`만. 중지·환불 안내(`target_unavailable`, `refund_done` 등)는 막지 않는다.
- 구독자에게 보이는 문구는 "이 계정은 확인이 필요해 알림을 멈췄어요"뿐. 신고 내용·신고자는 회원 화면에 나오지 않는다.
- 영구 차단 환불: `cherry_end_with_refund(구독, 'target_reported')`. 그로블 결제는 `manual_required`로 남아 A의 콘솔 '환불 필요' 목록에 뜬다.
- 화면 문구는 설계·시안 그대로. 시안에 없는 문구(신고 화면 등)는 초안을 부모 세션에 확인받는다.
- 알림톡·문자 실발송 없음. 환영 알림톡은 템플릿과 큐 함수만 두고 워커에서는 `CHERRY_WELCOME_ALIMTALK=1`일 때만 쌓는다(기본 꺼짐).
- 신고 접수 한도: IP 해시당 하루 5건, 전체 하루 300건.

## Review Focus

1. **신고 순간 워커가 이미 가져간 알림**: `sending` 상태로 가져간 `new_mutual`도 발송 직전 재확인에서 `blocked`로 끝나야 한다. → Task 2 테스트.
2. **신고 뒤 결제가 들어온 같은 대상 구독**: 신고 전 `awaiting_payment`였다가 결제로 `preparing`이 된 구독도 워커가 첫 수집 전에 멈춰야 한다. → Task 1 테스트(`cherry_hold_reported_subscription`).
3. **같은 대상에 신고가 두 번**: 한 건을 해제해도 다른 신고가 열려 있으면 재개하지 않는다. → Task 1 테스트.
4. **해제 뒤 막혔던 알림**: 해제하면 `blocked` 알림이 다시 `queued`가 되고 구독은 원래 상태(`preparing`/`active`/`past_due`)로 돌아간다. → Task 1 테스트.
5. **아이디가 바뀐 대상**: 신고 때 아이디로 찾은 instagram id가 저장되어, 구독의 아이디가 달라도 같은 id면 막힌다. → Task 1 테스트.

---

### Task 1: 신고 테이블·RPC 마이그레이션

**Files:**
- Create: `supabase/migrations/20261201300000_cherry_target_reports.sql`
- Test: `tests/cherry/target-reports-pglite.test.ts`(새)

**Interfaces (Produces, 모두 service_role 전용):**
- 테이블 `cherry_target_reports(id, username, instagram_id, reporter_contact, reporter_relation 'self'|'proxy', body, ip_hash, status 'suspended'|'confirmed'|'released', held_count, received_at, suspended_at, confirmed_at, confirmed_by, released_at, released_by, resolution_note)`, `cherry_target_holds(subscription_id pk, report_id, prior_status, prior_reason, held_at)`.
- `cherry_notifications.status`에 `blocked`, `kind`에 `welcome`, `cherry_refunds.reason`에 `target_reported`(이미 있으면 그대로).
- `cherry_target_suspended(p_instagram_id text, p_username text) returns boolean` — 열린 신고나 `cherry_target_blocks`가 아이디 또는 id로 맞으면 true.
- `cherry_subscription_suspended(p_subscription uuid) returns boolean`.
- `cherry_submit_target_report(p_username, p_contact, p_relation, p_body, p_ip_hash, p_ip_daily_limit, p_total_daily_limit) returns jsonb` → `{outcome:'accepted'|'limited'}`. 같은 트랜잭션에서 대상의 `preparing/active/past_due` 구독을 모두 보류하고 그 구독의 대기 `new_mutual`·`baseline_ready`를 `blocked`.
- `cherry_hold_reported_subscription(p_subscription uuid) returns jsonb` → `{held:boolean}`(워커용).
- `cherry_confirm_target_report(p_report uuid, p_operator uuid, p_note text) returns jsonb` → `{outcome:'done'|'not_allowed', ended, refundKrw}`. 같은 대상의 열린 신고를 모두 확인, 차단 등록, 살아 있는 구독을 `target_reported`로 종료·일할 환불, 중지 안내(`target_unavailable`, code `blocked`).
- `cherry_release_target_report(p_report uuid, p_operator uuid, p_note text) returns jsonb` → `{outcome:'done'|'not_allowed', resumed}`. 같은 대상의 다른 열린 신고가 없을 때만 보류 구독을 이전 상태로 되돌리고 `blocked` 알림을 `queued`로.
- `cherry_mutual_report(p_subscription uuid, p_user uuid) returns jsonb` → 주인이 아니면 null, 중단이면 `{suspended:true,username}`, 아니면 `{suspended:false, username, checkedAt, status, total, public, private, accounts:[{username, fullName, isPrivate}]}`(새로 맞팔된 계정 먼저).
- `cherry_member_image(p_event uuid, p_index int, p_user uuid) returns jsonb` → 주인이 아니면 null, `{key, suspended}`.
- `cherry_queue_welcome(p_limit int) returns int`.

- [ ] **Step 1: 실패하는 PGlite 테스트**(`describe('cherry target reports')`)
  - `두 구독이 같은 대상이면 신고 한 번에 둘 다 멈춘다`: 회원 둘이 `target_user`(id 9001) 구독 활성화, 각자 대기 `new_mutual`·`renewal_due` → 신고 `accepted` → 두 구독 `paused`/`target_reported`, 대기 `new_mutual` 두 건 `blocked`, `renewal_due`는 `queued`, `cherry_target_suspended('9001','target_user')` true, `cherry_claim_checks`·`cherry_enqueue_due` 뒤 새 확인 없음, `cherry_mutual_report` → `{suspended:true}`, `cherry_member_image` → `suspended:true`.
  - `확인하면 차단·일할 환불·재등록 거절`: 확인 → `cherry_target_blocks`에 행, 두 구독 `ended`/`target_reported`, 그로블 결제 환불 `manual_required`·사유 `target_reported`, `target_unavailable` 알림, 다른 회원의 같은 아이디 `cherry_begin_checkout` → `target_blocked`.
  - `해제하면 원래 상태로 재개`: 해제 → 구독 `active`, 보류 행 없음, `blocked` 알림 `queued`. 신고 두 건 중 한 건 해제 → 계속 `paused`.
  - `아이디가 바뀌어도 id로 막는다`: 신고 뒤 구독 아이디를 바꿔도 `cherry_subscription_suspended` true.
  - `워커가 나중에 결제된 구독도 멈춘다`: 신고 뒤 생긴 `preparing` 구독 → `cherry_hold_reported_subscription` `{held:true}`.
  - `리포트는 구독당 한 주소`: 기준 목록 뒤 `cherry_mutual_report`가 맞팔 1명·날짜, 다음 날 확인으로 맞팔 2명이 되면 같은 구독 ID로 2명·새 날짜. 남의 회원 → null.
  - `신고 한도`: 같은 IP 6번째 `limited`.
- [ ] **Step 2:** `npm test -- tests/cherry/target-reports-pglite.test.ts` → FAIL(함수 없음).
- [ ] **Step 3:** 마이그레이션 작성. check 제약 확장은 `pg_get_constraintdef`의 값 목록에 새 값을 더해 다시 만든다(A가 먼저 적용해도 A의 값 유지). 테스트는 이 마이그레이션까지 읽는다.
- [ ] **Step 4:** 같은 명령 → PASS. `npm test -- tests/cherry/service-pglite.test.ts` → PASS.
- [ ] **Step 5:** 커밋 `체리 신고: 신고 접수 즉시 중단·본인 확인·해제 RPC`.

### Task 2: 재확인 지점과 신고 서비스

**Files:**
- Create: `lib/services/cherry/target-reports.ts`, `lib/services/cherry/mutual-report.ts`
- Modify: `lib/services/cherry/notifications.ts`, `lib/services/cherry/checks.ts`, `lib/services/cherry/reports.ts`, `lib/services/cherry/worker.ts`, `app/api/cherry/images/[eventId]/[index]/route.ts`
- Test: `tests/cherry/target-reports-pglite.test.ts`, `tests/cherry/checks.test.ts`, `tests/cherry/messages-and-money.test.ts`

**Interfaces (Produces):**
- `target-reports.ts`: `isCherryTargetSuspended(input: { instagramId: string | null; username: string }): Promise<boolean>`(총괄 계획 그대로), `isCherrySubscriptionSuspended(id: string): Promise<boolean>`, `cherryTargetReportSchema`(zod: username·contact 3~120자·relation·body 0~2000자), `submitCherryTargetReport(input, ipHash): Promise<'accepted'|'limited'|'invalid_username'>`, `listCherryTargetReports(): Promise<CherryTargetReportRow[]>`, `cherryTargetReportActionSchema`, `resolveCherryTargetReport(action, operatorId): Promise<Record<string, unknown>>`.
- `notifications.ts`: `CHERRY_REPORT_BLOCKED_KINDS = ['new_mutual','baseline_ready']`, `CherryNotificationStore`(claim·loadSubscription·loadAccounts·loadMutualCounts·isSuspended·settle), `deliverClaimedCherryNotification(row, store, deps)`. 종류 `welcome` 추가.
- `checks.ts`: `CherryCheckDeps.isSuspended(target)`. 중단이면 `cherry_hold_reported_subscription` 후 비종결 연기(`target_reported`).
- `mutual-report.ts`: `loadMutualReport(subscriptionId, userId): Promise<CherryMutualReport | null>`, `loadMemberImage(eventId, index, userId): Promise<{ key: string | null; suspended: boolean } | null>`.

- [ ] **Step 1: 실패하는 테스트**
  - PGlite: `신고 전에 가져간 알림은 보내지 않는다` — `cherry_claim_notifications`로 `new_mutual`을 `sending`으로 가져간 뒤 신고 → PGlite 기반 store로 `deliverClaimedCherryNotification` → `sendSolapi` 호출 0번, 행 `blocked`.
  - checks: `신고로 멈춘 대상은 수집하지 않고 보류한다` — `isSuspended: true` → `runs` 0개, rpc `cherry_hold_reported_subscription`, 결과 `deferred`.
  - messages: `맞팔 계정 리포트 알림톡은 날짜와 공개·비공개 수를 담는다` — `buildCherryMessage('baseline_ready', 'maru.onair_', {mutuals:318}, {reportId:null, accounts:[], subscriptionId:'s1', counts:{public:251, private:67}, checkedAt:'2026-11-30T00:12:00Z'})` 본문에 `@maru.onair_님의 맞팔 계정 리포트 (2026.11.30)`, `현재 맞팔 318명을 저장했어요.`, `공개 251명 · 비공개 67명`, `/cherry/reports/s1`. `welcome` 본문에 `체리 구독이 시작됐어요. 새 맞팔이 생기면 이 번호로 알려드려요`.
- [ ] **Step 2:** `npm test -- tests/cherry` → 새 단언 FAIL.
- [ ] **Step 3:** 구현. 발송부는 `CHERRY_REPORT_BLOCKED_KINDS`이고 중단이면 `{status:'blocked', error_code:'target_reported'}`로 정산. 리포트 상세 수집은 중단이면 90분 전까지 15분 연기, 넘으면 상세 없이 마감. 워커에 `welcome` 단계(`CHERRY_WELCOME_ALIMTALK=1`일 때만). 이미지 API는 중단이면 403.
- [ ] **Step 4:** `npm test -- tests/cherry` PASS, `npx tsc --noEmit` 0.
- [ ] **Step 5:** 커밋 `체리 신고: 발송·리포트·이미지·워커 수집 직전 재확인`.

### Task 3: 신고 화면·도메인·푸터·콘솔

**Files:**
- Create: `app/cherry/report/page.tsx`, `components/cherry/report-form.tsx`, `app/api/cherry/target-reports/route.ts`, `app/api/admin/cherry/target-reports/route.ts`, `app/admin/console/cherry-target-report-panel.tsx`, `components/cherry/after-pay.css`, `tests/cherry/target-reports-routing.test.ts`
- Modify: `lib/services/cherry/public-domain.ts`, `components/cherry/shell.tsx`, `app/cherry/layout.tsx`(푸터 한 줄)

**Interfaces:**
- `POST /api/cherry/target-reports` `{ username, contact, relation: 'self'|'proxy', body }` → 200 `{outcome:'accepted'}` | 429 `{outcome:'limited'}` | 400 `{code:'INVALID'|'USERNAME'}`. 로그인 불필요, 같은 출처·JSON만.
- `GET /api/admin/cherry/target-reports` → `{ reports: CherryTargetReportRow[] }`, `POST` `{ action:'confirm'|'release', reportId, note }` → `{ outcome }`. 운영자만(`requireConsoleOperator`).
- `export function CherryTargetReportPanel(): JSX.Element`(부모 세션이 `cherry-service-console.tsx` 서비스 운영 화면에 끼운다).
- `components/cherry/shell.tsx`: `export function CherryFooter()` — 오른쪽 아래 작은 '신고' 링크(`/cherry/report`).
- `cherry.yeosachin.com/report` → `/cherry/report`로 rewrite, `POST /api/cherry/target-reports` 허용.

- [ ] **Step 1: 실패하는 테스트**: 체리 호스트 `GET /report` 응답 헤더 `x-middleware-rewrite`가 `/cherry/report`, `POST /api/cherry/target-reports` 통과, `GET /api/cherry/target-reports` 404.
- [ ] **Step 2:** 해당 파일 실행 → FAIL.
- [ ] **Step 3:** 구현. 신고 화면은 체리 앱 디자인(`ch-` 클래스), 문구는 부모 확인을 받은 초안. 콘솔 패널: 열린 신고 먼저, 대상 아이디·본인/대리·연락처·내용·접수/중단 시각·보류 구독 수·상태, '본인 확인(영구 차단·환불)'·'해제' 버튼(확인창), 처리자 이메일·시각. 확인 뒤 "그로블 정기결제 해지와 부분 환불은 그로블에서 처리" 안내.
- [ ] **Step 4:** 테스트 PASS, `npx tsc --noEmit` 0.
- [ ] **Step 5:** 커밋 `체리 신고: 비회원 신고 화면, 푸터 링크, 운영 콘솔 본인 확인·해제`.

### Task 4: 결제 후 화면·맞팔 계정 리포트

**Files:**
- Modify: `app/cherry/home/page.tsx`, `components/cherry/home-view.tsx`, `components/cherry/home-actions.tsx`, `app/cherry/reports/[reportId]/page.tsx`, `components/cherry/report-view.tsx`
- Create: `components/cherry/after-pay.tsx`(진행 4단계·축하·알림 미리보기), `components/cherry/mutual-report-list.tsx`(탭·더 보기, client), `docs/operations/cherry-alimtalk-templates.ko.md`

**Interfaces:**
- Consumes: Task 2의 `loadMutualReport`, `isCherrySubscriptionSuspended`.
- `CherryAfterPay({ subscription, mutuals, nowMs, celebrate, ... })`, `CherryPaymentWatch()`(결제 확인 대기 중 5초마다 `router.refresh()`, 최대 10분).
- 리포트 주소: `/cherry/reports/{subscriptionId}` = 맞팔 계정 리포트, `/cherry/reports/{reportId}` = 기존 새 맞팔 상세(유지).

- [ ] **Step 1:** 홈: `pay=checking`이고 구독이 없으면 "결제가 확인되면 바로 시작해요"와 대기 문구, 자동 새로고침. 구독이 생기면 시안 06: 축하("구독이 시작됐어요", "@{아이디}의 새 맞팔을 / 매일 확인해서 알려드릴게요."), 진행 4단계(① 결제 확인 `{n}개월 구독 · {금액}원` ② 목록 저장 ③ 첫 확인 예정 `12월 2일(수) 오전 9시` 꼴 ④ 카톡 알림), 카카오 채널 버튼(`NEXT_PUBLIC_CHERRY_KAKAO_CHANNEL_URL`이 있을 때만), "이런 알림이 와요" 예시, "내 서비스로 가기". 첫 새 맞팔 리포트 전까지 일반 홈에도 진행 단계를 보인다. 24시간 미저장이면 '전액 환불 받기'.
- [ ] **Step 2:** 중단된 구독은 홈 상태 문구 "이 계정은 확인이 필요해 알림을 멈췄어요", 리포트 목록·나중에 보인 맞팔 숨김. 종료 사유 `target_reported`는 기존 `target_blocked` 문구.
- [ ] **Step 3:** 시안 07: 제목 "@{아이디}님의 / 맞팔 계정 리포트", 설명 "가장 최근에 확인한 맞팔 목록이에요 (YYYY.MM.DD)", 요약 칸과 "맞팔 n명 · 공개 n · 비공개 n", [공개 계정 n | 비공개 계정 n] 탭, 줄마다 이니셜 얼굴·이름·아이디·인스타그램 아이콘 "확인하기"(`https://www.instagram.com/{아이디}/`), "{n}명 더 보기", "매일 확인할 때마다 이 페이지가 업데이트돼요." 기존 상세 리포트도 중단이면 같은 안내.
- [ ] **Step 4:** 알림톡 템플릿 문서(새 `baseline_ready`, `welcome`, `baseline_delayed`의 등록 문구·변수·버튼).
- [ ] **Step 5:** `npx tsc --noEmit` 0, 변경 파일 eslint 0, 로컬 화면 확인(390px).
- [ ] **Step 6:** 커밋 `체리 결제 후: 축하·진행 단계·맞팔 계정 리포트·환영 알림톡 템플릿`.

### Task 5: 검증·리뷰·운영 적용·병합

- [ ] `npm test -- tests/cherry`, `npx tsc --noEmit`, 변경 파일 eslint.
- [ ] 새 subagent에 `git diff origin/main...HEAD` 독립 리뷰 → 지적 반영.
- [ ] 격리 workdir에서 E 마이그레이션만 dry-run → allowlist 확인 → 적용 → 원격 history 확인(적용 전 `migration list`로 다른 세션 작업 여부 확인).
- [ ] PR(base `main`, 설명 끝 "파이프라인 맵: 변경 없음(체리 전용 변경)"), CI 통과 뒤 squash 병합.
