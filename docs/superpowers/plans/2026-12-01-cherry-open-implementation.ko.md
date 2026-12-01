# 체리 12/1 오픈 구현 계획 (총괄)

> **For agentic workers:** REQUIRED SUB-SKILL: 각 트랙 세션은 superpowers:writing-plans로 이 문서의 해당 트랙을 상세 계획으로 옮긴 뒤 superpowers:executing-plans(또는 subagent-driven-development)로 구현한다. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 승인된 설계대로 랜딩 → 사전분석 → 로그인 시트 → 구독 카드 → 그로블 정기결제 → 결제 후 화면·리포트, 그리고 신고 즉시 중단까지 운영에 올린다.

**Architecture:** 설계가 서로 독립된 하위 시스템 셋(결제·구독 / 사전분석·랜딩 / 결제 후·신고)으로 나뉘므로, 이 문서는 트랙 사이의 경계(파일 소유, 주고받는 이름과 타입, 운영 적용 순서)만 정한다. 각 트랙은 별도 세션이 이 경계 안에서 자기 상세 계획을 쓰고 구현해 PR로 낸다. 이 세션은 경계 정리(Task 0), 화면 연결(Task 4), 운영(Task 5), 최종 검증(Task 6)을 맡는다.

**Tech Stack:** Next.js 16 App Router, React 19, Supabase(공유 DB, SECURITY DEFINER RPC, PGlite 테스트), Vitest, 그로블 웹훅, OpenAI API, Cloud Run 체리 워커.

**Spec:** [docs/superpowers/specs/2026-11-29-cherry-open-flow-design.ko.md](../specs/2026-11-29-cherry-open-flow-design.ko.md), 시안 `design/cherry-open-mockups/`(03 결과, 04·05 카드, 06 결제 후, 07 리포트, 08 알림톡, 09 로그인 시트, 01 랜딩).

## Global Constraints

- 정가 `CHERRY_LIST_PRICE_KRW = 10000`. 상품: `reservation` 4,900원/1개월/`EkE6Vv`, `reservation_6m` 27,000원/6개월/`KVEWDL`, `earlybird_monthly` 7,900원/1개월/`KEKYDL`, `earlybird_6m` 39,000원/6개월/`VFVdLk`. 사전예약 두 상품은 2027-11-30까지 사전예약자에게만 판매.
- 화면 숫자는 코드에서 계산: 월 가격 = 금액 ÷ 개월 수, 할인율 = round((1 − 월 가격 ÷ 10000) × 100), 하루 약 = round(월 가격 × 12 ÷ 365). 결과는 7,900→21%, 6,500→35%·214원, 4,900→51%, 4,500→55%·148원이어야 한다.
- 구독 카드 결제 버튼 문구는 요금제와 상관없이 "체리 시작하기". 가격 블록에 6개월 총액을 쓰지 않는다. 실제 결제액은 결제 조건 줄("6개월마다 39,000원 자동 결제 · 언제든 해지", 1개월 "매월 7,900원 자동 결제 · 언제든 해지")에만.
- 화면 문구는 설계 3·4·7·7-1절과 시안의 문구를 그대로 쓴다. `app/page.tsx` 판독기 랜딩 카피는 건드리지 않는다. '매일 아침'이라고 쓰지 않는다. 체리 랜딩에 '그로블'을 쓰지 않는다.
- 비공개 대상은 결제까지 가지 않는다(프로필 + 지원 알림 신청만). 비공개 화면에 가격·할인율을 보이지 않는다.
- 카카오 버튼: #FEE500 바탕, 검은 말풍선 심볼, 글자 검정 85%, 모서리 12px.
- 키·토큰·쿠키·사용자 UUID를 읽거나 출력하거나 기록하지 않는다. OpenAI 키는 사용자가 Secret Manager `cherry-openai-api-key`에 넣고, 코드는 환경 변수 `CHERRY_OPENAI_API_KEY`만 읽는다.
- 브랜치는 `codex/`로 시작, PR → 관련 검사·독립 리뷰 → main 병합. main 직접 push 금지. `public/namchin/` 커밋 금지.
- 마이그레이션은 트랙별 시각 범위를 쓴다: A `20261201100000`~`20261201199999`, B `20261201200000`~`…299999`, E `20261201300000`~`…399999`. 운영 적용은 격리 workdir로 자기 마이그레이션만, dry-run과 allowlist 확인 후, 적용 뒤 원격 history 확인. 한 번에 한 세션만 적용한다(적용 전 `supabase migration list`로 다른 세션 작업 중인지 확인).
- 운영 DB 변경은 지금 배포된 코드가 계속 돌아가도록 더하기만 한다(새 컬럼은 기본값, RPC 시그니처를 바꿀 때는 새 이름이나 기본값 인자). 마이그레이션 적용 → PR 병합 순서.
- 알림톡·문자 실발송, 실결제·환불, 판매 스위치(`cherry_settings.sales_enabled`) 변경은 사용자 확인 후에만.
- 분석 파이프라인 맵(`lib/services/admin/pipeline-map.ts`)은 판독기용이라 체리 변경과 무관하다. PR 설명에 "파이프라인 맵: 변경 없음(체리 전용 변경)" 한 줄을 남긴다.

## Review Focus

1. **로그인하고 돌아왔는데 대상 확인이 만료됨**: `/cherry/start?check={id}&step=plan`으로 돌아왔을 때 확인 행이 만료(404)되면 아이디 입력 화면과 "계정 확인 시간이 지났어요. 아이디를 다시 입력해 주세요."가 나와야 한다. 빈 화면이나 무한 로딩이면 안 된다. → Task 4 테스트.
2. **그로블 웹훅 중복·순서 뒤바뀜**: 같은 `RENEWAL` 이벤트가 두 번 오거나 `INITIAL`보다 먼저 오면 기간이 두 번 늘거나 결제가 고아가 되면 안 된다(이벤트 ID 멱등, 주문번호 없는 갱신은 기록 후 운영 확인). → Track A 테스트.
3. **사전예약 번호를 남이 먼저 씀**: 이미 다른 회원에 연결된 번호를 입력하면 "이미 사용된 번호예요"만 나오고 누구인지 알 수 없어야 하며, 6번째 시도부터는 그날 막힌다(회원·IP 각각 하루 5회). → Track A 테스트.
4. **신고 순간 이미 워커가 집어 간 알림**: 같은 대상을 여러 구독자가 등록했을 때 신고 한 번으로 모든 구독의 수집·대기 알림·리포트·이미지가 막혀야 하고, 신고 전에 워커가 가져간 알림도 발송 직전 재확인에서 막혀야 한다. → Track E 테스트.
5. **OpenAI 실패·지연**: 계정 분석이 실패하거나 키가 없어도 사전분석 결과는 프로필과 숫자만으로 나와야 하고(분석 칸 생략), 결과 화면이 로딩에 갇히면 안 된다. 비공개 계정은 프로필 사진 주소가 없어도 이니셜 얼굴로 나온다. → Track B 테스트.

---

## 트랙과 파일 소유

같은 파일을 두 트랙이 고치지 않는다. 아래에 없는 파일이 필요하면 새 파일을 만들고, 남의 파일은 import만 한다.

| 트랙 | 맡는 일(설계 절) | 소유 파일 |
|---|---|---|
| 이 세션 | Task 0 경계 정리, Task 4 화면 연결, Task 5 운영, Task 6 최종 검증 | `components/cherry/start-flow.tsx`, `app/cherry/start/page.tsx`, `lib/services/cherry/ip-hash.ts`(새), 운영 콘솔에 E 패널을 끼우는 한 줄 |
| A 결제·구독 | 2절 상품·가격, 4절 카드, 5절 정기결제 웹훅, 7절 동의, 3절 5번 사전예약 판별·번호 연결, 약관·환불 안내(7-1절 약관 조항 포함), 콘솔 환불 처리 | `lib/services/cherry/{contracts,checkout,groble,billing,store,admin}.ts`, `lib/services/cherry/offers.ts`(새), `lib/services/groble/webhook.ts`(새 파서 추가만), `components/cherry/plan-card.tsx`(새), `app/api/cherry/checkout/`, `app/api/cherry/reservation-claims/`(새), `app/api/admin/cherry/route.ts`, `app/admin/console/cherry-service-console.tsx`, `app/terms/`, `app/cherry/refund/`, 마이그레이션 A, `tests/cherry/{groble,messages-and-money,rules}.test.ts` |
| B 사전분석·랜딩 | 3절 1~5번 화면(랜딩·결과·비공개 신청·로그인 시트), OpenAI 전환(사전분석과 리포트 요약 모두) | `lib/services/cherry/{target-checks,ai-summary}.ts`, `components/cherry/target-result.tsx`(새), `components/cherry/login-sheet.tsx`(새), `app/api/cherry/target-checks/`, `app/api/cherry/private-requests/`(새), `public/cherry/landing.*`와 메타·OG, 마이그레이션 B, `tests/cherry/landing-*.test.ts` |
| E 결제 후·신고 | 3-1절 결제 후 화면·리포트·알림톡, 7-1절 신고·즉시 중단·본인 확인 | `components/cherry/{home-view,home-actions,report-view}.tsx`, `app/cherry/home/`, `app/cherry/reports/`, `app/cherry/report/`(새, 신고 화면), `lib/services/cherry/{notifications,reports,checks,worker}.ts`, `lib/services/cherry/target-reports.ts`(새), `app/api/cherry/images/`, `app/api/cherry/target-reports/`(새), `app/api/admin/cherry/target-reports/`(새), `app/admin/console/cherry-target-report-panel.tsx`(새), `lib/services/cherry/public-domain.ts`, `components/cherry/shell.tsx`, 마이그레이션 E, `tests/cherry/checks.test.ts` |
| C 비공개 연결 | 6절, 오픈 후 별도 계획 | 이번 범위 밖 |

`checks.ts`는 E 소유다. B는 `collectCherryProfiles`를 import만 한다.

## 트랙 사이 인터페이스

**Task 0이 만드는 것(모든 트랙의 출발점)**
- `lib/services/cherry/ip-hash.ts`: `export function cherryIpHash(request: Request, env?: Record<string, string | undefined>): string` (지금 `checkout.ts`의 함수를 그대로 옮김).
- `lib/services/cherry/target-checks.ts`로 옮김: `CherryTargetView`(지금 `contracts.ts`), `requestTargetCheck`, `loadTargetCheck`, `targetView`(지금 `checkout.ts`). 동작은 그대로.

**A가 만드는 것**
- `lib/services/cherry/offers.ts`
  ```ts
  export type CherryPlanTerm = '1m' | '6m';
  export interface CherryPlanOption {
      code: 'reservation' | 'reservation_6m' | 'earlybird_monthly' | 'earlybird_6m';
      term: CherryPlanTerm; priceKrw: number; monthlyKrw: number; discountPct: number; perDayKrw: number;
  }
  export interface CherryPlanOffers { audience: 'reservation' | 'earlybird'; options: Record<CherryPlanTerm, CherryPlanOption> }
  export function planPricing(priceKrw: number, months: 1 | 6): Pick<CherryPlanOption, 'monthlyKrw' | 'discountPct' | 'perDayKrw'>;
  export async function resolveCherryPlanOffers(userId: string): Promise<CherryPlanOffers | null>;
  ```
- `components/cherry/plan-card.tsx`
  ```ts
  export function CherryPlanCard(props: {
      offers: CherryPlanOffers; initialTerm: CherryPlanTerm;
      target: { id: string; username: string; imagePath: string | null };
      email: string | null;
      /** 번호로 사전예약을 연결한 뒤 서버에서 카드를 다시 받기 위해 부른다. */
      onOffersChanged: () => void;
  }): JSX.Element;
  ```
  카드 제목("새 맞팔 알림을 시작할게요" / "사전예약 전용 혜택가로 지금 시작할 수 있어요"), 토글, 가격 블록, 동의 3개, "체리 시작하기", 결제창 이동, 오류 문구, 일반 카드의 사전예약 번호 링크까지 카드 안에서 끝낸다.
- 결제 요청: `POST /api/cherry/checkout` 본문 `{ targetCheckId, offerCode, expectedAmountKrw, termsVersion: 'cherry-2026-12-v1', consents: { terms: true, privacy: true, restriction: true } }`.

**B가 만드는 것**
- `CherryTargetView`에 더하는 필드: `isPrivate: boolean`, `analysis: { headline: string; points: { label: string; body: string }[] } | null`. 비공개도 프로필 사진·이름·숫자를 채운다.
- `components/cherry/target-result.tsx`
  ```ts
  export function CherryTargetResult(props: {
      target: CherryTargetView; subject: '남친' | '짝남' | '전남친';
      signedIn: boolean; reservationVerified: boolean;
      onNotify: () => void; onRestart: () => void;
  }): JSX.Element;
  ```
  공개는 결과 화면과 하단 고정 "새 맞팔 알림 받기"(누르면 `onNotify`), 비공개는 프로필 + "카카오 로그인하고 알림 받기"(로그인 상태면 `POST /api/cherry/private-requests`, 아니면 `/cherry/start?check={id}&step=private`로 돌아오는 카카오 로그인) + 사전예약 접이식.
- `components/cherry/login-sheet.tsx`
  ```ts
  export function CherryLoginSheet(props: {
      open: boolean; target: { username: string; imagePath: string | null }; redirectTo: string; onClose: () => void;
  }): JSX.Element | null;
  ```

**E가 만드는 것**
- `lib/services/cherry/target-reports.ts`: `export async function isCherryTargetSuspended(input: { instagramId: string | null; username: string }): Promise<boolean>` (신고 일시 중단이나 영구 차단이면 true).
- `app/admin/console/cherry-target-report-panel.tsx`: `export function CherryTargetReportPanel(): JSX.Element` (이 세션이 콘솔에 끼운다).
- 영구 차단 환불은 기존 `cherry_end_with_refund(p_subscription, p_reason => 'target_reported')`로 `cherry_refunds`에 남기고, A의 콘솔 환불 목록에 그대로 뜬다.

## 운영 적용 순서

1. Task 0과 설계·시안·이 계획을 한 PR로 main에 병합.
2. A·B·E 세션을 동시에 시작한다. 각 세션은 `git fetch origin` 뒤 `origin/main`에서 자기 브랜치(`codex/cherry-open-a-billing`, `codex/cherry-open-b-preanalysis`, `codex/cherry-open-e-after-pay`)를 만든다.
3. 각 트랙: 상세 계획 → 구현 → 관련 테스트·타입체크 → 독립 리뷰 → 마이그레이션 운영 적용 → PR 병합. 판매 스위치는 꺼진 채로 둔다.
4. A·B 병합 뒤 Task 4(화면 연결), E 병합 뒤 콘솔 패널 연결.
5. Task 5 운영 → Task 6 최종 검증 → 판매 스위치는 사용자 확인 후.

---

### Task 0: 경계 정리 (이 세션, 트랙 시작 전)

**Files:**
- Create: `lib/services/cherry/ip-hash.ts`
- Modify: `lib/services/cherry/checkout.ts`, `lib/services/cherry/target-checks.ts`, `lib/services/cherry/contracts.ts`, `components/cherry/start-flow.tsx`, `app/api/cherry/target-checks/route.ts`, `app/api/cherry/target-checks/[checkId]/route.ts`

**Interfaces:** Produces 위 "Task 0이 만드는 것".

- [ ] **Step 1:** `cherryIpHash`를 `ip-hash.ts`로, `requestTargetCheck`·`loadTargetCheck`·`targetView`·`proxiedImage`·IP 한도 상수와 `CherryTargetView`를 `target-checks.ts`로 옮기고 import를 고친다. 동작은 바꾸지 않는다.
- [ ] **Step 2:** `npx tsc --noEmit` → 오류 0. `npm test -- tests/cherry` → 전부 통과.
- [ ] **Step 3:** 커밋 `체리 오픈 준비: 대상 확인 함수와 IP 해시를 트랙 경계에 맞게 분리`, 이 브랜치 PR(설계·시안·계획 포함) → 독립 리뷰 → 병합.

### Task 1: Track A 결제·구독 (별도 세션)

상세 계획: `docs/superpowers/plans/2026-12-01-cherry-open-a-billing.ko.md`(세션이 작성). 반드시 들어갈 산출물과 테스트:

- 마이그레이션 A: `cherry_offers`에 `reservation_6m`(27,000/6개월/`KVEWDL`)·`earlybird_6m`·`earlybird_monthly`의 금액·주기·결제창 주소와 판매 기간(사전예약 2027-11-30까지). 정가 10,000. 사전예약 회원이면 사전예약 1개월·6개월, 아니면 얼리버드 1개월·6개월을 돌려주는 RPC `cherry_resolve_plan_offers(p_user)`. 결제 시작 RPC는 `offerCode`를 받아 그 회원이 살 수 있는 상품인지, 금액이 화면에 보인 값과 같은지 확인.
- 정기결제 웹훅: `subscription_payment.completed`(INITIAL은 지금 `cherry_record_payment`와 같게, RENEWAL은 같은 `ref` 구독에 회차 결제 기록·이용 기간을 `nextBillingDate`까지), `failed`(최종 실패만 표시), `refunded`(회차 `merchantUid`로 결제에 환불 기록, 해지로 보지 않음), `cancel_requested`(`cancel_at_period_end`), `terminated`(종료·감시 중단). 이용 기간 기준을 그로블 결제 주기로. 첫 목록 24시간 미저장 전액 취소는 유지.
- 동의: `CHERRY_TERMS_VERSION = 'cherry-2026-12-v1'`, 동의 id `terms`·`privacy`·`restriction`. `restriction` 아래 문장은 설계 7-1절 인용문 그대로. '모두 동의' 17.5px.
- 사전예약 번호 연결: `POST /api/cherry/reservation-claims` `{ phone }`, 로그인 회원만, 회원·IP 각각 하루 5회, 결과 `claimed` | `in_use`("이미 사용된 번호예요") | `not_found`("예약한 번호를 찾지 못했어요. 번호를 다시 확인해 주세요.") | `limited`. 문자 인증 없음.
- 약관(12/1 공고·12/8 시행 개정 이력 추가): 정기결제·6개월, 이용 제한·신고 시 일시 중단 근거, 영구 차단 시 남은 기간 일할 환불, 사전예약 프로모션 조건(설계 7절 목록 그대로). `/cherry/refund` 환불 안내도 같은 내용.
- 콘솔 환불: 그로블 결제 환불 건은 토스 자동 환불을 부르지 않고 '그로블에서 환불한 뒤 완료 처리'로. 사유 '신고 영구 차단'과 일할 금액 표시.
- 카드 컴포넌트(`plan-card.tsx`)는 시안 04·05와 `design/cherry-open-mockups/plan.css`의 가격 블록 규칙을 따른다.
- 테스트(이름은 세션이 정하되 이 단언은 꼭): `planPricing(7900,1)` → `{monthlyKrw:7900,discountPct:21,perDayKrw:260}`, `planPricing(39000,6)` → `{6500,35,214}`, `planPricing(4900,1)` → `{4900,51,161}`, `planPricing(27000,6)` → `{4500,55,148}`; 같은 RENEWAL 이벤트 두 번 → 기간 한 번만 늘어남; RENEWAL이 INITIAL보다 먼저 → 기록만 하고 구독 생성 없음; 사전예약 회원이 아닌데 `reservation_6m`으로 결제 시작 → 거절; 번호 연결 `in_use`·`not_found`·6번째 `limited`(PGlite).

### Task 2: Track B 사전분석·랜딩 (별도 세션)

상세 계획: `docs/superpowers/plans/2026-12-01-cherry-open-b-preanalysis.ko.md`(세션이 작성).

- 랜딩: `design/cherry-open-mockups/build-landing.mjs`의 `swap()` 목록이 바꿀 문구의 정답이다. 이것을 `public/cherry/landing.html`·`landing.css`·`landing.js`에 실제로 반영하고, 메타·OG의 '사전예약 300명'·'11월 30일 자정'을 바꾼다. HERO 입력 칸은 `/cherry/start`로 아이디와 변형(`v`)을 넘겨 바로 확인을 시작한다.
- 사전분석: 프로필 수집 뒤 공개 계정이면 OpenAI로 `analysis`(헤드라인 1개 + 항목 3개: 최근 활동, 팔로잉·팔로워 비율, 알림으로 알 수 있는 것)를 만든다. 모델은 공식 문서로 확인한 저가형, 키는 `CHERRY_OPENAI_API_KEY`. 실패·키 없음이면 `analysis: null`로 끝낸다. 비공개도 프로필 사진·이름·숫자를 보이게.
- 리포트 요약(`ai-summary.ts`)도 OpenAI로 바꾸되 `summarizeCherryAccount`의 시그니처와 `CherryEventSummary` 모양은 유지(E가 그대로 쓴다).
- 비공개 지원 알림 신청: 새 테이블(회원·대상 아이디·신청 시각, 회원+대상 유일), `POST /api/cherry/private-requests` `{ targetCheckId }`. 알림톡 발송은 만들지 않는다(지원 시작 때 사용자 확인 후 별도).
- 결과 화면·로그인 시트 컴포넌트는 시안 03·09 그대로(로그인 시트 제목 23px 한 줄, 좁은 화면에서는 폭에 맞춰 줄어듦, 사전예약 안내 접이식, 약관·개인정보처리방침 링크).
- 테스트: OpenAI 호출 실패 → 확인 결과 `done`이고 `analysis === null`; 키 없음 → 호출 없이 `analysis === null`; 비공개 → `isPrivate === true`이고 `imagePath`·숫자 채워짐, `analysis === null`; 같은 회원·대상 비공개 신청 두 번 → 한 건; 랜딩 HTML에 '300명'·'11월 30일 자정'·'그로블' 문자열이 없음.

### Task 3: Track E 결제 후·신고 (별도 세션)

상세 계획: `docs/superpowers/plans/2026-12-01-cherry-open-e-after-pay.ko.md`(세션이 작성). 법적 안전 조치가 먼저, 결제 후 화면이 다음.

- 신고·즉시 중단: 새 테이블(대상 아이디·instagram id, 연락처, 본인/대리, 내용, 접수·중단·확인·해제 시각과 처리자). 신고 접수 RPC는 한 트랜잭션에서 그 대상의 모든 구독의 수집 중단·대기 알림 차단·리포트 열람 차단을 한다. 발송 직전(`notifications.ts`)·리포트 화면·이미지 API·워커 수집(`checks.ts`)이 `isCherryTargetSuspended`로 다시 확인. 본인 확인 → `cherry_target_blocks` 등록 + 구독 종료·일할 환불(`cherry_end_with_refund`, 사유 `target_reported`), 해제 → 재개. 구독자 안내 "이 계정은 확인이 필요해 알림을 멈췄어요"(신고 내용·신고자 비공개).
- 신고 화면 `cherry.yeosachin.com/report`(로그인 없음, 횟수 제한, 도메인 연결은 `public-domain.ts`)와 체리 앱 화면 푸터 구석의 작은 '신고' 링크(`shell.tsx`). 랜딩 푸터의 '신고' 링크는 B가 `build-landing.mjs`대로 넣고 `/report`로 연결한다.
- 결제 후: 시안 06(결제 확인 → 축하, 진행 4단계, 첫 확인 예정 시각), 환영 알림톡(문구는 설계 3-1절 3번, 실발송은 사용자 확인), 시안 07 리포트(구독당 한 페이지, 제목 "@{아이디}님의 맞팔 계정 리포트", 날짜는 설명 끝, 공개/비공개 탭, 인스타그램 확인하기 버튼), 08 알림톡, 24시간 미저장 시 '전액 환불 받기'.
- 테스트: 구독 2개가 같은 대상 → 신고 1번에 두 구독 모두 대기 알림 `blocked`·리포트 403; 신고 전에 워커가 가져간 알림 → 발송 직전 재확인으로 미발송; 본인 확인 뒤 다른 회원이 같은 아이디로 사전분석 → `blocked`; 해제 → 수집 재개; 리포트 페이지는 매일 같은 주소에서 목록·날짜만 바뀜.

### Task 4: 화면 연결 (이 세션, A·B 병합 뒤)

**Files:**
- Modify: `components/cherry/start-flow.tsx`, `app/cherry/start/page.tsx`
- Test: `tests/cherry/start-flow.test.tsx`(새, 흐름 상태 전환만)

**Interfaces:** Consumes A의 `resolveCherryPlanOffers`·`CherryPlanCard`, B의 `CherryTargetResult`·`CherryLoginSheet`.

- [ ] **Step 1: 실패하는 테스트**: `step=plan`인데 확인 행 404 → 입력 화면과 "계정 확인 시간이 지났어요. 아이디를 다시 입력해 주세요."; 로그아웃 상태에서 `onNotify` → 로그인 시트가 열리고 `redirectTo === '/cherry/start?check={id}&step=plan'`; 로그인 상태에서 `onNotify` → 카드; `plan=monthly` → `initialTerm '1m'`, 없거나 `6months` → `'6m'`; 변형 없음 → 키워드 '남친'.
- [ ] **Step 2:** `npm test -- tests/cherry/start-flow.test.tsx` → FAIL.
- [ ] **Step 3:** 입력 → 확인 대기 → 결과 → (로그인 시트) → 카드로 상태를 잇는다. 시작 페이지는 단일 offer 대신 `resolveCherryPlanOffers` 결과와 `plan` 쿼리를 넘긴다. E 병합 뒤 운영 콘솔에 `CherryTargetReportPanel`을 끼운다.
- [ ] **Step 4:** 테스트 PASS, `npx tsc --noEmit` 오류 0.
- [ ] **Step 5:** 커밋, PR → 독립 리뷰 → 병합.

### Task 5: 운영 (이 세션)

- [ ] PR #724(요금 확정 기록·문자 발신번호 설정) 상태 확인 → 리뷰·병합.
- [ ] 사용자에게 `cherry-openai-api-key` 등록 요청(값은 사용자가 입력) → 워커 서비스에 `CHERRY_OPENAI_API_KEY`로 연결, Vercel에도 같은 이름.
- [ ] 체리 워커 재배포, 스케줄러 재개(체리 작업만, `dev-standard-qa-*`는 건드리지 않음). 재배포 뒤 `/api/cherry/worker` tick 한 번 정상 응답 확인.
- [ ] 그로블 상품 ID는 첫 웹훅에서 확인해 `cherry_offers.groble_product_id`를 채운다.

### Task 6: 최종 검증 (이 세션)

- [ ] 판매 스위치를 끈 채 테스터 계정으로 운영 흐름 확인: 랜딩 입력 → 사전분석(공개·비공개 각 1개) → 로그인 시트 → 카드(일반·사전예약) → 그로블 결제창 주소·`ref` 확인(실결제는 사용자 확인).
- [ ] 390px·360px에서 로그인 시트 제목·설명 한 줄, 카드 가격 블록 줄바꿈 확인.
- [ ] 신고 화면으로 테스트 대상 신고 → 리포트·이미지 403, 대기 알림 차단 확인 → 해제.
- [ ] 결과를 사용자에게 보고하고 판매 스위치 켜기 확인을 받는다.

## 트랙 세션 브리프 공통 문장

- 이 문서와 설계 문서를 먼저 읽고, 자기 트랙의 소유 파일만 고친다. 남의 파일이 꼭 필요하면 멈추고 이 세션에 메시지를 보낸다.
- 상세 계획은 위 경로에 한국어로 쓰고, 검토를 기다리지 않고 구현한다(설계는 사용자 승인됨). 설계에 없는 화면 문구·가격 결정은 추측하지 말고 이 세션에 묻는다.
- 실발송·실결제·판매 스위치·키 값은 다루지 않는다.
