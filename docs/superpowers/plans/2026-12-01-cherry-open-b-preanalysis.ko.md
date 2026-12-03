# 체리 오픈 Track B: 사전분석·랜딩 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 랜딩 HERO 아이디 입력에서 무료 사전분석(프로필 + OpenAI 계정 분석) 결과·비공개 지원 알림 신청·카카오 로그인 시트까지를 운영에 올린다.

**Architecture:** 사전분석은 기존 `cherry_target_checks` 워커 경로를 그대로 쓰고, 공개 계정 판정이 끝나면 OpenAI Responses API로 분석 문구를 만들어 같은 행의 새 `analysis` 칸에 넣는다(실패·키 없음·AI 스위치 꺼짐이면 `null`). OpenAI 호출은 새 `lib/services/cherry/openai.ts` 하나로 모으고 리포트 요약(`ai-summary.ts`)도 같은 호출을 쓴다. 화면은 start-flow가 끼워 쓸 수 있는 독립 컴포넌트 두 개(`CherryTargetResult`, `CherryLoginSheet`)로 만들고, 랜딩은 `build-landing.mjs`의 `swap()` 목록을 정적 파일에 실제로 반영한다.

**Tech Stack:** Next.js 16 App Router, React 19, Supabase(SECURITY DEFINER RPC, PGlite 테스트), Vitest(jsdom), OpenAI Responses API(fetch 직접 호출), Playwright 렌더.

**Spec:** [설계](../specs/2026-11-29-cherry-open-flow-design.ko.md) 1절, 3절 1~5번, 9절 AI 결정 · [총괄 계획](2026-12-01-cherry-open-implementation.ko.md) Task 2 · 시안 `design/cherry-open-mockups/` 01·03·09.

## Global Constraints

- 화면 문구는 설계 3절과 시안 03·09, `build-landing.mjs`의 문구를 그대로 쓴다. 없는 문구는 부모 세션에 묻는다. '그로블'·'매일 아침'을 랜딩에 쓰지 않는다. `app/page.tsx` 판독기 카피는 건드리지 않는다.
- 비공개 화면에 가격·할인율을 보이지 않는다. 비공개도 프로필 사진·이름·숫자를 보이고, 사진 주소가 없으면 이니셜 얼굴.
- 카카오 버튼: #FEE500 바탕, 검은 말풍선 심볼, 글자 검정 85%, 모서리 12px.
- OpenAI 키는 환경 변수 `CHERRY_OPENAI_API_KEY`만 읽는다. 키 값을 출력·기록하지 않는다. 오류 메시지에 응답 본문을 넣지 않는다.
- 모델 `gpt-6-luna`. 근거: https://developers.openai.com/api/docs/models/gpt-6-luna (입력 $0.10 / 출력 $0.50 per 1M, 입력 text·image, structured_outputs, `reasoning.effort`에 `none` 지원). `gpt-5-nano`는 https://developers.openai.com/api/docs/deprecations 에서 2026-12-11 종료 예정이고 권장 대체 모델이 `gpt-6-luna`.
- 요청은 `store: false`, `reasoning.effort: 'none'`, `text.format`은 `json_schema` + `strict: true`.
- 소유 파일만 고친다: `lib/services/cherry/{target-checks,ai-summary}.ts`, 새 파일, `app/api/cherry/target-checks/`, `app/api/cherry/private-requests/`, `public/cherry/landing.*`와 메타·OG(원본 `design/namchin-demand/og/b*.html`), 마이그레이션 B, `tests/cherry/landing-*.test.ts`. `checks.ts`·`shell.tsx`·`auth-buttons.tsx`는 import만. 소유자 없는 `lib/services/cherry/account.ts`(탈퇴 정리 한 줄)와 `lib/services/cherry-analytics.ts`(랜딩 CTA 선택자)는 최소 수정.
- 마이그레이션 시각 `20261201200000`~`20261201299999`, 운영 DB는 더하기만(새 칸은 null 허용, 새 테이블·RPC).

## Review Focus

1. **OpenAI가 느리거나 멈춤**: 응답이 늦어도 확인 행이 `running`에 갇히지 않아야 한다 → 호출에 12초 제한, 넘으면 `analysis: null`로 `done`. (Task 2 테스트: 중단으로 끝난 fetch → `analysis === null`)
2. **모델이 형식에 안 맞는 답을 냄**(필드 누락·빈 문자열·`status: incomplete`·refusal): 예외 없이 `analysis: null`. (Task 2 테스트)
3. **비공개 대상의 사진 주소가 없음**: 결과·로그인 시트 모두 이니셜 얼굴. (Task 4 테스트)
4. **로그인 세션이 끊긴 채 비공개 신청**(401): 로그인 버튼으로 바뀌고, 화면이 '신청 중'에 멈추지 않는다. (Task 4 테스트)
5. **랜딩 아이디 칸을 비우고 제출 / `@`·링크째 입력**: 비우면 이동하지 않고 칸에 초점, 값은 그대로 넘겨 서버 정규화에 맡긴다. 유기 방문에는 `v`를 붙이지 않는다(A/B 귀속 보호). (Task 5 테스트)

---

### Task 1: DB — 분석 칸, 비공개 지원 알림 신청 테이블·RPC·API

**Files:**
- Create: `supabase/migrations/20261201200000_cherry_open_preanalysis.sql`, `lib/services/cherry/private-requests.ts`, `app/api/cherry/private-requests/route.ts`
- Modify: `lib/services/cherry/account.ts` (탈퇴 시 `forgetCherryPrivateRequests` 호출 한 줄)
- Test: `tests/cherry/private-requests-pglite.test.ts`, `tests/cherry/private-requests-route.test.ts`

**Interfaces:**
- Produces(DB): `cherry_target_checks.analysis jsonb null`(객체만), 테이블 `cherry_private_requests(id, user_id → users on delete cascade, username, instagram_id, target_check_id, created_at, notified_at, unique(user_id, username))`, RPC `cherry_request_private_support(p_user uuid, p_target_check uuid) returns jsonb` → `{outcome:'requested', created:boolean}` | `{outcome:'not_found'}`, RPC `cherry_forget_private_requests(p_user uuid) returns void`.
- Produces(TS): `privateRequestSchema = z.object({ targetCheckId: z.string().uuid() }).strict()`, `requestCherryPrivateSupport(userId, targetCheckId): Promise<'requested' | 'not_found'>`, `forgetCherryPrivateRequests(userId): Promise<void>`.
- Route: `POST /api/cherry/private-requests` → 200 `{ requested: true }` / 400 `INVALID` / 401 / 404 `NOT_FOUND` / 503 `UNAVAILABLE`.

- [ ] **Step 1: 실패하는 PGlite 테스트** — 기존 cherry 마이그레이션들 + B 마이그레이션 적용. `private` 확인 행으로 같은 회원이 두 번 신청 → 두 번째 `created:false`, 행 1개. 다른 회원 → 2개. `ok` 결과·만료·다른 회원 소유 확인 행 → `not_found`. `cherry_forget_private_requests` → 그 회원 행만 삭제. `analysis`에 배열 → 체크 제약 위반.
- [ ] **Step 2:** `npx vitest run tests/cherry/private-requests-pglite.test.ts` → FAIL.
- [ ] **Step 3:** 마이그레이션 작성. RPC는 `security definer set search_path = ''`, 확인 행 조건 `status='done' and result_code='private' and expires_at > now() and (user_id is null or user_id = p_user)`, `on conflict (user_id, username) do nothing`. RLS 켜기, `revoke all … from public, anon, authenticated`, `grant … to service_role`(테이블·함수 모두).
- [ ] **Step 4: 라우트 테스트** — 세션·RPC 모킹: 잘못된 id → 400, 비로그인 → 401, `not_found` → 404, 정상 → 200 `{requested:true}`이고 RPC 인자가 `{p_user, p_target_check}`.
- [ ] **Step 5:** 구현 후 PASS, 커밋 `체리 사전분석: 분석 칸과 비공개 지원 알림 신청 저장`.

### Task 2: OpenAI 호출과 사전분석 `analysis`

**Files:**
- Create: `lib/services/cherry/openai.ts`, `lib/services/cherry/target-analysis.ts`
- Modify: `lib/services/cherry/target-checks.ts`
- Test: `tests/cherry/preanalysis.test.ts`

**Interfaces:**
- Produces: `CHERRY_OPENAI_MODEL = 'gpt-6-luna'`; `class CherryOpenAiError extends Error { code }`(`missing_key` | `http` | `incomplete` | `refusal` | `invalid` | `network`); `cherryOpenAiJson<T>(request: { name; schema; instructions; text; images?: string[]; maxOutputTokens; timeoutMs; parse(value: unknown): T }, deps?: { env?; fetch? }): Promise<T>`; `hasCherryOpenAiKey(env?)`.
- Produces: `interface CherryTargetAnalysis { headline: string; points: { label: string; body: string }[] }`, `CHERRY_ANALYSIS_LABELS = ['최근 활동', '팔로잉·팔로워 비율', '알림으로 알 수 있는 것']`, `targetFacts(profile, nowMs)`, `analyzeCherryTarget(profile, deps?): Promise<CherryTargetAnalysis | null>`.
- Produces: `CherryTargetView`에 `isPrivate: boolean`, `analysis: CherryTargetAnalysis | null`. `processTargetCheck(id, deadlineAtMs, deps?: Partial<CherryTargetCheckDeps>)`.

- [ ] **Step 1: 실패하는 테스트**
  - `targetView`: `private` 행 → `isPrivate === true`, `fullName`·세 숫자·`imagePath` 채워짐, `analysis === null`. `ok` 행의 `analysis` 그대로. `not_found` → 숫자 `null`.
  - `processTargetCheck`(가짜 deps): 공개 + OpenAI 503 → `finish` 패치 `status:'done'`, `result_code:'ok'`, `analysis:null`. 키 없음 → fetch 0회, `analysis:null`. 비공개 → 분석 호출 없이 `result_code:'private'`, 숫자·사진 주소 저장. `ai_enabled:false` → 호출 없음.
  - `analyzeCherryTarget` 정상: 본문 `model:'gpt-6-luna'`, `store:false`, `reasoning.effort:'none'`, `text.format.type:'json_schema'`, `strict:true`; 라벨 3개가 `CHERRY_ANALYSIS_LABELS` 순서. `status:'incomplete'`·refusal·필드 누락·중단(AbortError) → `null`.
  - `targetFacts`: 팔로워 412·팔로잉 388 → 비율 94; 최근 게시물 3일 전.
- [ ] **Step 2:** `npx vitest run tests/cherry/preanalysis.test.ts` → FAIL.
- [ ] **Step 3:** `openai.ts` — `POST https://api.openai.com/v1/responses`, 이미지는 `input_image`(`data:image/jpeg;base64,…`, `detail:'low'`), 응답은 `output[].type==='message'`의 `content[].type==='output_text'`. `AbortSignal.timeout(timeoutMs)`.
- [ ] **Step 4:** `target-analysis.ts` — 사실(팔로워·팔로잉·게시물 수, 팔로잉/팔로워 비율, 마지막 게시물 며칠 전, 최근 30일 게시물 수)을 코드에서 계산해 넘기고, 모델은 헤드라인과 세 문장만 쓴다. 소개글·캡션·사진은 보내지 않는다. 규칙: 준 사실만, '~예요' 말투, 핵심 구절 1~2개를 `**`로 감쌈, 외모·나이·성별·연애·건강 추측 금지, 시간에 따른 변화 단정 금지. 정리: 공백 접기, 헤드라인 60자·본문 140자로 자름, 빈 값이면 `null`. 12초 제한, `max_output_tokens: 600`.
- [ ] **Step 5:** `target-checks.ts` — 판정이 `ok`이고 `settings.ai_enabled`일 때만 분석, 결과를 `complete` 패치의 `analysis`로 저장. `targetView`는 비공개도 프로필을 보인다.
- [ ] **Step 6:** PASS, 커밋 `체리 사전분석: OpenAI 계정 분석과 비공개 프로필 표시`.

### Task 3: 리포트 요약을 OpenAI로

**Files:** Modify `lib/services/cherry/ai-summary.ts` · Test `tests/cherry/preanalysis.test.ts`(별도 describe)

**Interfaces:**
- Consumes: Task 2 `cherryOpenAiJson`.
- Produces: `summarizeCherryAccount(input: CherrySummaryInput, deps?: { env?; fetch? }): Promise<CherryEventSummary>` — 첫 인자와 반환 모양 유지. `verifiedGender`, `CherrySummaryInput` 유지. Vertex 예산 장부·`CHERRY_DAILY_VERTEX_USD` 제거.

- [ ] **Step 1: 실패하는 테스트** — 이미지 2장 → 요청에 `input_image` 2개(`data:image/jpeg;base64,`); `statedGender:'female'`·`genderEvidence:'she/her'`·소개글에 'she/her' → `gender:'female'`; `interest:'확인 어려움'` → `null`; 태그 `#` 제거·5개까지. 키 없음 → `CherryOpenAiError`(`missing_key`)로 던짐(호출부가 `ai_status:'failed'`로 처리).
- [ ] **Step 2:** FAIL → 구현(기존 프롬프트·정리 규칙 그대로, 스키마는 strict JSON schema로, 길이 제한은 정리 단계에서 자름) → PASS. `tests/cherry/messages-and-money.test.ts` PASS. 커밋 `체리 리포트 요약을 OpenAI로 전환`.

### Task 4: 결과 화면·로그인 시트 컴포넌트

**Files:**
- Create: `components/cherry/target-result.tsx`, `components/cherry/target-result.module.css`, `components/cherry/login-sheet.tsx`, `components/cherry/login-sheet.module.css`
- Test: `tests/cherry/target-result.test.tsx`

**Interfaces(총괄 계획 그대로):**
- `CherryTargetResult(props: { target: CherryTargetView; subject: '남친' | '짝남' | '전남친'; signedIn: boolean; reservationVerified: boolean; onNotify: () => void; onRestart: () => void }): JSX.Element`
- `CherryLoginSheet(props: { open: boolean; target: { username: string; imagePath: string | null }; redirectTo: string; onClose: () => void }): JSX.Element | null`
- 공개 → 시안 03 위쪽(헤드라인 "{subject} 계정을 찾았어요!", 프로필 카드, "이 계정이 아니에요"→`onRestart`, `analysis`가 있을 때만 계정 분석 카드, 하단 고정 "새 맞팔 알림 받기"→`onNotify` + 방패 안심 문구). 비공개 → 시안 03 아래쪽(🔒 비공개 배지, 어두운 카드, "카카오 로그인하고 알림 받기", 접이식 "혹시 사전예약자이신가요?", `reservationVerified`면 "사전예약 혜택이 확인됐어요"). 비공개 버튼: 로그인 상태면 `POST /api/cherry/private-requests`, 아니면 `AuthButtons`로 `/cherry/start?check={id}&step=private` 복귀. `step=private`로 돌아오고 로그인 상태면 한 번 자동 저장. 401이면 로그인 버튼으로.
- 로그인 시트: 시안 09(제목 23px 한 줄·좁으면 폭에 맞춰 줄어듦, 설명 한 줄, "카카오로 3초만에 시작하기", 접이식 "사전예약하셨나요?", 약관·개인정보처리방침 링크). 바깥·Esc로 닫힘, `role="dialog"`·`aria-modal`.

- [ ] **Step 1: 실패하는 테스트**(jsdom, `react-dom/client` + `act`, `AuthButtons` 모킹)
  - 공개 + `analysis` → '남친 계정을 찾았어요!', 라벨 3개, `**3일 전**` → `<b>3일 전</b>`, CTA → `onNotify` 1회, '이 계정이 아니에요' → `onRestart`.
  - `analysis: null` → '계정 분석' 없음, CTA 있음.
  - 비공개·`imagePath: null` → 이니셜 얼굴, '원'·'%'·'할인' 없음, 비로그인 → `redirectTo === '/cherry/start?check={id}&step=private'`.
  - 비공개 로그인 → 클릭 시 `POST /api/cherry/private-requests` `{targetCheckId}`, 200 → 완료 문구, 401 → 로그인 버튼, URL에 `step=private` → 클릭 없이 1회 저장.
  - `reservationVerified` → '사전예약 혜택이 확인됐어요', 접이식 없음.
  - 시트: `open:false` → 없음; 열림 → 제목·설명·`redirectTo`, `/terms`·`/privacy#namchin` 링크, Esc·바깥 클릭 → `onClose`, 사진 없으면 이니셜.
- [ ] **Step 2:** FAIL → 구현 → PASS, 커밋 `체리 사전분석 결과 화면과 카카오 로그인 시트`.

### Task 5: 랜딩 반영과 메타·OG

**Files:**
- Modify: `public/cherry/landing.{html,css,js}`, `lib/services/cherry-analytics.ts`, `design/namchin-demand/og/{b,b-crush,b-ex}.html`, `public/cherry/og{,-crush,-ex}.jpg`, `tests/cherry/landing-variant.test.ts`
- Replace: `tests/cherry/landing-reservation.test.ts`(예약 폼이 사라짐) → `tests/cherry/landing-open.test.ts`

**Interfaces:**
- Produces: HERO 제출 → `/cherry/start?username={입력값}` + 광고 arm이면 `&v={bf|crush|ex}`, 유기 컨셉이면 `&concept={crush|ex}`. 모든 `[data-check-cta]`는 `#check`로 스크롤하고 입력 칸에 초점. 푸터 `<details class="footer-business">`와 구석 `<a class="footer-report" href="/report">신고</a>`.

- [ ] **Step 1: 실패하는 테스트**
  - 기본·짝남·전남친 렌더에 '300명'·'11월 30일 자정'·'그로블'·'Groble'·'사전 예약하기'·`interest-form` 없음. `<title>체리 · 남친 맞팔 알리미</title>`, 설명·OG 제목·설명에 '12월 10일까지 얼리버드 최대 35% 할인'.
  - `build-landing.mjs` 결과 문구(HERO 버튼, "지금 분석하기", "지금 등록해야<br>얼리버드 할인을<br>받을 수 있어요.", FAQ "얼리버드 할인은 언제까지인가요?", 신뢰 문장) 있음.
  - landing.js: 'maru.onair_' 제출 → `/cherry/start?username=maru.onair_`; 광고 `?v=ex` → `&v=ex`; 유기 `concept=crush` → `&concept=crush`이고 `v` 없음; 빈 값 → 이동 없음·초점. 귀속 쿠키 테스트 유지.
- [ ] **Step 2:** FAIL 확인.
- [ ] **Step 3:** `swap()` 목록을 HTML에 그대로 반영(스크립트 세 줄은 실제 페이지라 유지하고 버전만 올림, 신고 링크는 `/report`). 메타 설명 끝 문장 → '12월 10일까지 얼리버드 최대 35% 할인.', `og:title`·`twitter:title` "남친 맞팔 알리미 체리 · 12월 10일까지 얼리버드 최대 35% 할인", `og:description`·`twitter:description` "남친이 맞팔하자마자 누군지 카톡으로 알려드려요. 12월 10일까지 얼리버드 최대 35% 할인.", `og:image:alt`의 '사전예약 선착순 300명' → 같은 할인 문구.
- [ ] **Step 4:** `landing-open.css`를 `landing.css`로 옮기고 사라진 요소(초대장·예약 폼·카운트다운) 전용 규칙을 지운다. `landing.js`에서 예약·카운트다운·초대장 코드를 지우고 아이디 제출·CTA 스크롤·하단 고정 바(HERO 입력 칸과 하단 CTA가 안 보일 때만)를 넣는다. `cherry-analytics.ts`의 CTA 선택자를 `[data-check-cta]`로, HERO 제출도 CTA 클릭으로 센다.
- [ ] **Step 5:** OG 원본 세 장의 배지를 "12월 10일까지 얼리버드 최대 35% 할인"으로 바꿔 1200×630 JPG로 다시 렌더.
- [ ] **Step 6:** `tests/cherry/landing-*.test.ts` PASS, 390px·360px 렌더를 `out/01-landing.png`와 비교, 커밋 `체리 랜딩 오픈: HERO 아이디 입력, 얼리버드 문구, 사업자 정보 접이식, 신고 링크`.

### Task 6: 검증·리뷰·운영 적용·병합

- [ ] `npx vitest run tests/cherry`, `npx tsc --noEmit --pretty false`, 변경 파일 `npx eslint`.
- [ ] 컴포넌트를 임시 미리보기로 390·360px 렌더해 시안 03·09와 비교(미리보기 파일은 커밋하지 않음).
- [ ] 새 subagent에 diff 독립 리뷰 → 지적 반영.
- [ ] 격리 workdir로 B 마이그레이션만 dry-run → allowlist 확인 → 적용 → 원격 history 확인(적용 전 `migration list`로 다른 세션 확인).
- [ ] PR(base main, "파이프라인 맵: 변경 없음(체리 전용 변경)"), CI 통과·PR #756 main 반영 확인 → 병합 직전 랜딩 렌더 재확인 → squash 병합.
