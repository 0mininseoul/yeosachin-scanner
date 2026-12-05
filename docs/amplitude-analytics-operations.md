# Amplitude 제품 분석 운영 가이드

Amplitude는 클라이언트 제품 퍼널을 보는 보조 분석 도구다. 결제·주문·분석 상태의 원장은 Supabase이며, Amplitude 수치로 결제 장부를 확정하지 않는다.

## 운영 조회 기준

- 운영 이벤트 조회는 Amplitude MCP/connector가 아니라 로컬 canonical `main` worktree의 `.env.local` 키를 사용한 공식 Amplitude REST API로만 수행한다. Connector가 다른 프로젝트(예: `GATITA`)를 반환할 수 있으므로 운영 근거로 사용하지 않는다.
- 실행 전에 `git worktree list`로 canonical `main` 경로를 확인하고, 그 worktree의 `.env.local`에서 `NEXT_PUBLIC_AMPLITUDE_API_KEY`와 `AMPLITUDE_SECRET_KEY`를 안전하게 주입한다. 현재 feature worktree의 환경변수나 connector의 기본 프로젝트를 사용하지 않는다.
- 조회 대상 프로젝트가 `yeosachin`인지 프로젝트 설정/API 응답으로 확인한다. 키가 없거나 프로젝트 식별이 일치하지 않으면 조회를 중단하며 다른 프로젝트로 대체하지 않는다.
- 키·secret·Authorization 헤더·raw export 파일·user/device 식별자와 원시 이벤트 payload는 터미널, 로그, 문서, 커밋, 채팅에 남기지 않는다. `.env.local`은 직접 `source`하지 않고 안전한 환경 주입 방식을 사용한다.

공식 참고 문서:

- [Unified Browser SDK](https://amplitude.com/docs/sdks/analytics/browser/browser-unified-sdk)
- [Session Replay SDK와 sampling](https://amplitude.com/docs/sdks/session-replay/session-replay-standalone-sdk)

## 1. 환경과 초기화

- `NEXT_PUBLIC_AMPLITUDE_API_KEY`에 프로젝트 API key를 설정한다. 이 값은 브라우저 SDK 식별용 공개 구성이지 서버 비밀이 아니다.
- 최상위 client provider가 `@amplitude/unified`의 `initAll`을 생명주기 동안 한 번만 초기화한다. key 누락이나 SDK 실패는 제품 흐름을 중단하지 않는다.
- 인증 전에는 익명 상태를 사용하고, 인증 후 Amplitude user ID는 Supabase UUID만 사용한다. 이메일, 전화번호, 인스타그램 아이디를 ID나 user property로 설정하지 않는다.
- Groble 승인 결제는 주문 소유자 기준의 제한된 `earlybird_payment_approved` 이벤트를 전송한다. 서버 수집은 그 외에 플랜 로그인 직후 결제 리디렉션, 분석 파이프라인 lifecycle(`analysis_started`, `analysis_completed`, `analysis_failed`)과 인증된 공유 관측 endpoint/Kakao Share webhook의 bounded 공유 사건이다. 분석과 공유 이벤트는 원장의 request UUID와 닫힌 상태만 best-effort로 보내며 전송 실패가 제품 흐름을 실패시키지 않는다.
- Analytics 자동 수집은 세션 경계를 포함해 전부 끈다. page URL·view, form·element·frustration interaction, file download, network, web vitals·performance, attribution은 수집하지 않고 닫힌 allowlist의 명시 이벤트만 전송한다. 허용 핵심 경로에서 사용자의 클릭·스크롤 행동 관찰은 URL 정규화·마스킹을 적용한 Session Replay interaction이 맡는다. 일반 autocapture는 이 속성 allowlist를 우회할 수 있으므로 별도 안전 계약이 생기기 전까지 켜지 않는다.
- Session Replay는 Next Production build(`NODE_ENV=production`)에서 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_ENABLED=true`이고 경로·개인정보 조건도 통과할 때만 후보가 된다. 별도의 `NEXT_PUBLIC_VERCEL_ENV` 설정은 요구하지 않는다. 현재 승인된 Production beta 운영값은 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_SAMPLE_RATE=1`(100%)이며, 허용 핵심 경로의 모든 세션을 검증할 수 있다. 런타임은 형식이 맞는 `0.01`(1%)부터 `0.10`(10%)까지와 정확한 `1`(100%)만 지원하며, 형식 오류 또는 범위 밖 값은 fail-closed `sampleRate: 0`으로 비활성화한다.

## 2. 개인정보 경계

SDK localStorage 캐시의 remote config는 실시간 승인으로 취급하지 않고 초기화 전에 제거한다. SDK 타임아웃과 캐시 거부는 joined config의 `captureEnabled: false`로 Replay 수집을 비활성화한다.

Session Replay 허용 경로 템플릿은 `/`, `/privacy`, `/terms`, `/login`, `/analyze`, `/betatest`, `/earlybird`, `/mypage`, `/progress/:requestId`, `/result/:requestId`, `/share/:token`이다. 허용 경로의 query·hash와 동적 request ID·share token은 local UGC filter rule이 Replay meta와 batched click·scroll interaction을 영속화하기 전에 식별자와 query가 없는 정적 경로 템플릿으로 치환한다. 알 수 없는 경로와 admin·API 경로는 allowlist 밖에서 fail-closed로 Replay를 중지하며, 중지된 세션은 새 페이지/세션 전까지 다시 시작하지 않는다.

DNT 또는 GPC(Global Privacy Control) opt-out이면 fail-closed로 `sampleRate: 0`, `capture_enabled: false`로 Replay를 차단한다. Vercel의 enable·sample 환경변수가 rollout 활성화와 표본율을 권위 있게 결정한다. 신뢰한 Amplitude remote config는 `capture_enabled: true`인지 확인하는 emergency veto로만 사용하며, upstream `sample_rate`와 다른 설정은 적용하거나 전달하지 않는다. Amplitude가 `capture_enabled: false`를 반환하면 Replay를 차단하고, remote config 응답 오류·실패·형식 오류도 fail-closed `sampleRate: 0`으로 처리한다. Replay의 click·scroll interaction은 batching을 켜서 수집하지만 network·console·performance·document title 수집은 끈다. 일반 Analytics autocapture도 page URL·view, form·element·frustration interaction을 포함해 계속 끈 상태다.

Replay는 설치된 SDK가 지원하는 가장 낮은 기본 수준인 `light`를 사용하며, 결과 전용 allowlist의 일반 텍스트와 media는 실제 화면처럼 보이게 한다. 전역 `form`/`input`/media/DOM attribute 마스킹·차단은 사용하지 않는다. `[data-amp-mask]`와 `[data-amp-block]`은 컴포넌트 allowlist/denylist로 관리한다.

사용자 입력 이메일·전화번호 같은 연락처는 Replay나 event에 보내지 않고 해당 입력 UI에서 계속 마스킹한다.

- 결과·공유 결과·profile preview·demo의 대상 요약, 순위 카드, private row, 프로필 이미지, 일반 설명·score·layout은 관측한다.
- 로그인·회원정보·결제 입력, 이메일·전화번호·인증정보, 사용자가 직접 입력하는 target field와 자유 입력, query/share token/cookie, raw 오류 원문, 운영자 진단은 계속 mask/block한다.
- 새 result child component는 기본 masked이며 privacy contract test에 명시적으로 추가한 뒤에만 해제한다. page-wide unmask selector는 만들지 않는다.

명시 이벤트와 속성은 닫힌 allowlist를 통과하며 명시 이벤트에는 페이지 URL을 보내지 않는다. Replay URL은 local UGC filter rule으로 정규화한다. 이벤트 속성에서는 인스타그램 식별자·이름·bio·댓글·caption·이미지·미디어·결제 연락처를 모두 제외한다. 이메일·전화번호, 사용자가 입력한 Instagram target과 bio/comment/caption 원문은 event·user property에 보내지 않고 denylist UI에서 보호한다. 결과 카드의 이름·이미지는 이벤트 속성에는 보내지 않지만 위 결과 전용 Replay allowlist에서는 화면 QA를 위해 보이게 한다.

## 3. 이벤트와 허용 속성

이벤트 vocabulary:

- 유입·인증: `landing_viewed`, `target_submitted`, `auth_started`, `auth_completed`, `login_prompted`
- 사전 검사·demo: `preflight_started`, `preflight_succeeded`, `preflight_blocked`, `preflight_failed`, `exclusion_decided`, `demo_result_viewed`, `demo_result_expanded`
- precheckout UX: `precheckout_blite_available`, `precheckout_blite_result_viewed`, `precheckout_blite_fallback_selected`, `precheckout_blite_gender_confirmation_completed`, `precheckout_blite_preview_cta_clicked`, `precheckout_demo_started`, `precheckout_demo_completed`, `precheckout_demo_failed`, `precheckout_plan_gate_reached`
  - `precheckout_blite_result_viewed.duration_ms`는 브라우저의 사전점검 시작 시각부터 실제 미리보기 결과 화면이 표시될 때까지의 시간이다. 시작 시각을 복구할 수 없으면 시간을 생략한다. `precheckout_demo_completed.duration_ms`는 그래프 시작부터 결과 또는 대체 화면 전환까지의 시간이다.
- 플랜·결제 이동: `plan_viewed`, `plan_selected`, `checkout_started`, `checkout_redirected`
- 플랜 로그인 콜백이 바로 그로블로 이동하는 경우에는, 유효한 Amplitude 브라우저 세션 정보로 `auth_completed`와 `checkout_redirected`를 응답 후 전송한다. 결제창의 실제 표시와 승인 여부는 이 이벤트로 확인할 수 없다.
- 결제 확인: `payment_confirmed_viewed`, `earlybird_status_viewed`
- 분석·결과: `analysis_started`, `analysis_completed`, `analysis_failed`, `result_viewed`
- 공유: `result_share_initiated`, `result_share_copy_succeeded`, `result_share_handoff_completed`, `result_share_cancelled`, `result_share_failed`, `result_shared_confirmed`, `shared_result_opened`

허용 properties는 `plan_id`, `required_plan_id`, `amount_krw`, `stage`, `status`, `duration_ms`, 닫힌 `error_code`, 구간화한 followers/following 수, UTM `source`·`medium`·`campaign`·`content`·`term`, 내부 preflight/order/request UUID, 결과 수, `share_channel`, `share_outcome`, 서버가 정한 `traffic_class`로 제한한다. UTM 속성 중 bounded dynamic 계약은 아래의 `source`에만 적용하며, `medium`·`campaign`·`content`·`term`은 각각 기존의 닫힌 vocabulary를 유지한다. 공유 링크 유입은 토큰이 아닌 `source=shared` 표식으로만 이어진다. `error_code`의 사전 검사 하위 사유는 `HANDLE_FORMAT_INVALID`, `TARGET_NOT_FOUND`, `TARGET_PRIVATE`, `PLAN_CAPACITY_EXCEEDED`, `EXCLUSION_RULE_VIOLATION`, `PROVIDER_TEMPORARY_FAILURE`를 사용한다. `plan_id`에 `plus`가 존재하는 것은 공통 스키마 호환을 위한 것이며 Plus 대기 신청 전용 분석을 뜻하지 않는다.

### Acquisition `source` 계약

- `source`는 앞뒤 공백을 제거하고 영문을 소문자로 정규화한 값을 받는다. 빈 값과 64자를 초과한 값은 버리고, 1자 이상 64자 이하만 수집한다.
- 정확히 일치하는 별칭은 `chatgpt.com` → `chatgpt`, `thread`·`threads.net` → `threads`, `twitter`·`twitter.com`·`x.com` → `x`, `everytime.kr` → `everytime`로 변환한다.
- 위 경계를 통과한 처음 보는 값은 코드 변경 없이 향후 유입 차트에 새 breakdown 값으로 나타난다. 사용자는 이 bounded arbitrary `source` 계약과 개인적이거나 예상하지 못한 문자열이 수집될 수 있는 위험을 명시적으로 승인했다. 이 예외는 `source`에만 해당하며, 연락처·Instagram 식별자·자유 입력·원문 등 기존 속성 개인정보 제한은 그대로다.
- `medium`은 기존의 닫힌 vocabulary로 계속 수집하지만 acquisition 차트의 breakdown에는 사용하지 않는다.
- **역사적 한계:** 이전 closed parser가 버린 알 수 없는 `source` 값은 사후에 복원할 수 없다. `landing_leads`도 같은 parser를 사용했다. 다만 제출된 lead 일부는 referrer가 남아 있을 수 있어 domain 단위의 부분적인 offline 분석은 가능할 수 있다. 이는 손실된 `source` 원값의 복원으로 간주하지 않는다.

공유 사건은 의미를 합치지 않는다. clipboard resolve는 링크 복사, Web Share resolve는 OS handoff, Kakao의 `result_shared_confirmed`는 공식 Share webhook이 확인한 전송이다. 버튼 click, URL prewarm, `/api/share/enable` 성공은 confirmed share가 아니다. 같은 사건을 인증된 서버 endpoint가 Axiom에도 best-effort로 기록한다.

`payment_confirmed_viewed`의 의미는 이름 그대로 결제 확인 화면 조회다. `paid`·`analysis_in_progress`·`completed` 주문의 화면을 본 사실을 기록할 뿐 결제 승인이나 매출을 뜻하지 않으며, 이름은 기존 대시보드 호환을 위해 유지한다. 실매출은 Supabase에서 `payment.completed` webhook event의 `disposition=accepted`, 연결된 order, 양수 금액·paid_at이 모두 일치하고 `traffic_class=external`인 lineage만 확정한다. `payment_id + paid_at + 양수 금액`만으로는 합성 E2E 주문을 걸러낼 수 없다.

`earlybird_payment_approved`는 Groble `payment.completed`의 `accepted` 이벤트가 외부 사용자 주문, 결제 식별자, 양수 실결제액과 일치할 때 보낸다. `paid_at`을 이벤트 시각으로, `groble-payment-approved:<order UUID>`를 `insert_id`로 사용한다. 웹훅 응답 후 전송하며 인증된 일일 크론이 누락분을 회수한다. 전송 원장은 승인 원본과 분리하며 2026-12-03 02:19 KST부터 적용한다. 최초 전송 시도 6일 이후에도 미확인 상태라면 Amplitude 중복 방지 기간을 넘기기 전에 원장과 대조한다.

유료 Cloud Run 워커는 `AMPLITUDE_API_KEY`를 `yeosachin-amplitude-ingestion-key`의 고정 버전으로 사용한다. 표준 배포 스크립트는 운영 유료 워커에서 버전 1을 사용한다. 버전을 교체할 때는 `ANALYSIS_CAPACITY_AMPLITUDE_API_KEY_SECRET_VERSION`을 지정한다.

분석 lifecycle은 서버가 정본이다. `analysis_started`는 admission 이후 Cloud Task가 첫 job을 시작한 시점, `analysis_completed`는 결과가 조회 가능한 terminal 시점, `analysis_failed`는 terminal 실패 시점이다. 서버 원장의 멱등 키는 `(request_id, event_name)`이고, 같은 요청의 Cloud Tasks 재시도는 같은 Amplitude `insert_id`를 사용한다. 과거 클라이언트 발화와의 차이는 `analysis_lifecycle_events` 원장 및 기간별 terminal 성공 요청 수와 대조해 누락량으로 기록한다.

preflight 실패 사유의 원인 확인 결과, 현재 POST 경로는 인증·본문/아이디 형식·Idempotency-Key·admission 검사를 `analysis_preflights` 생성 RPC보다 먼저 수행한다. 따라서 이 단계에서 거절된 `VALIDATION_ERROR`는 생성된 preflight 행이 purge된 것이 아니라, 원장에 남을 대상 자체가 없었던 경우다. provider 조회·제외 결정 단계에서 발생한 실패는 preflight 행과 별도 PII 없는 `analysis_preflight_failures` 원장에 bounded reason code로 남긴다. 과거 Amplitude의 단일 `VALIDATION_ERROR`는 사후에 세분화할 수 없으므로 새 수집분부터 `HANDLE_FORMAT_INVALID`, `TARGET_NOT_FOUND`, `TARGET_PRIVATE`, `PLAN_CAPACITY_EXCEEDED`, `EXCLUSION_RULE_VIOLATION`, `PROVIDER_TEMPORARY_FAILURE`로 구분한다.

로그인 시점을 결제 클릭으로 늦추는 익명 preflight는 다음 경계를 따른다. 익명 행은 `user_id IS NULL`로 만들고, 짧은 만료의 서명 claim token을 발급한다. token은 OAuth `next` 상태에 포함하고 callback 서버가 검증·일회성 claim한 뒤에만 `earlybird_orders`를 만들 수 있다. token은 이벤트나 user property에 보내지 않는다. `analysis_preflights`의 브라우저 읽기·갱신은 authenticated owner 정책 또는 claim hash와 만료를 transaction-local context로 제시한 anon/authenticated RLS 정책만 통과하며, 이 경로에서 service role로 소유권을 우회하지 않는다. 익명 profile summary와 현재 유료 분석 selector는 Apify이며 selfhosted_auth는 별도 canary다. 동일 target snapshot은 PII-free input hash로 24시간 재사용하고, IP·디바이스 해시 기준 10분당 5회 및 일일 기본 300회의 상한을 둔다. 상한을 넘으면 새 외부 요청 대신 로그인 계속하기 경로로 폴백한다. preflight가 확정한 적격성·플랜 카드·가격 snapshot을 그대로 반환하므로 비로그인 화면도 현재 카탈로그 가격을 사용한다. `/api/analysis/start`, `/api/earlybird/checkout`, 진행·결과·마이페이지는 계속 인증을 요구하며, 익명 preflight는 분석을 시작할 수 없다. ready 화면의 예시 결과는 사용자 UUID 기반 demo run이 아니라 published synthetic fixture의 읽기 전용 projection이다.

## 4. 활성 대시보드 운영 계약

실제 이벤트가 한 건 이상 수신된 뒤, 아래 운영 대시보드가 없을 때만 로그인된 Comet 브라우저의 Amplitude UI에서 Production API key가 연결된 프로젝트를 선택하고 `얼리버드 전환 대시보드`를 만든다. 차트 생성 API를 사용하지 않고 기존 대시보드를 중복 생성하지 않는다. Preview도 같은 프로젝트를 쓴다면 알려진 테스트 Supabase UUID를 user segment에서 제외한다. 이메일이나 전화번호로 테스트 사용자를 구분하지 않는다.

현재 운영 대시보드는 [Amplitude `얼리버드 전환 대시보드`](https://app.amplitude.com/analytics/shiny-disk-989835/dashboard/p7w87cf8)이다. 저장된 전체 차트에서 taxonomy seed user ID `00000000-0000-4000-8000-000000000001`을 제외한다. 아래 정본 5개 차트는 모두 `Asia/Seoul`(KST) 시간대를 사용하고, 해당 시각을 포함하는 동일한 시작일 필터 `2026-08-07 00:00 KST 이후`를 적용한다.

1. **유입 추이 및 채널:** `landing_viewed`의 일별 unique users를 `source`로만 breakdown한다. `medium`이나 campaign을 이 차트의 grouping에 추가하지 않는다.
2. **핵심 UX 퍼널:** `preflight_succeeded`는 provider/profile 사전 조회가 기술적으로 성공했다는 신호일 뿐, 사용자가 데모 결과를 끝까지 본 visible-result 단계가 아니다. 그 화면 경험의 완료는 `precheckout_demo_completed`로 측정한다. 차트는 unique users, conversion window 7일, 순서 고정으로 `landing_viewed` → `preflight_started` → `exclusion_decided` → `precheckout_demo_completed` → `precheckout_plan_gate_reached` → `plan_selected` → `auth_completed` → `checkout_redirected` → `payment_confirmed_viewed`를 사용한다.
3. **전환 시간 분포:** 핵심 UX 퍼널과 정확히 같은 `landing_viewed` → `preflight_started` → `exclusion_decided` → `precheckout_demo_completed` → `precheckout_plan_gate_reached` → `plan_selected` → `auth_completed` → `checkout_redirected` → `payment_confirmed_viewed`의 아홉 개 이벤트를 같은 순서로 사용한다. unique users 기준, 7일 이내 완료 조건에서 metric은 `전환 시간`, visualization은 `분포`로 설정하고 첫 이벤트부터 마지막 이벤트까지 걸린 전환 시간의 중앙값을 표시한다. 총 전환율은 별도 `핵심 UX 퍼널`에서 본다.
4. **사전 조회 실패:** `preflight_failed` event totals를 일별로 보고 `error_code`로 breakdown한다. unique users가 아닌 실패 사건 수를 측정한다. `preflight_succeeded`는 제외하고, 비공개·지원 범위·플랜/베타 수용량 등을 정상적으로 판정한 `preflight_blocked` business block도 제외한다.
5. **결제 확인:** `payment_confirmed_viewed` event totals를 일별로 보고 `plan_id`로 breakdown하되, `basic`과 `standard`만 filter한다. unique users나 `amount_krw`를 측정하지 않는다. 이 차트는 결제 확인 화면 조회 관측용이며 revenue ledger가 아니다. 매출 원장은 Supabase다.

### 활성 코호트 시작일 근거

- 익명 preflight의 핵심 구조는 2026-08-05의 `a2cdfd3e2b92ff6546d54480cabd150d5f22390a` 커밋에서 들어왔지만, landing/analyze의 잔여 로그인 gate 때문에 당시 저장소의 공개 UI 정의에는 익명 landing → preflight-before-login 흐름이 완전히 반영되지 않았다.
- 저장소상 공개 UI 전환 기준은 canonical main commit history의 `1bb8051ed6473a36a119574aa75dd61bba557cff`(`fix: allow anonymous landing preflight handoff (#296)`)이며, 커밋 시각은 2026-08-06 15:54:57 KST다. 해당 시각의 Production 배포 완료나 실제 공개 트래픽 전환 시점은 별도로 검증하지 않았다.
- canonical main commit history 기준으로 UI 정의가 하루 중 바뀐 2026-08-06에는 이후 익명 preflight runtime DB hotfix도 이어졌다. 따라서 활성 5개 차트의 funnel-definition-consistent inclusive cohort는 `2026-08-07 00:00 KST 이후`다. 8월 7~8일의 checkout/OAuth 안정화는 로그인 지연 순서를 바꾸지 않았으며, 필요하면 8월 9일 시작 민감도 분석으로 해당 안정화 이후의 성능을 분리해 본다.

### 역사적 대시보드 정리

이전 9개 패널 계약과 구형 funnel 순서는 현재 운영 기준이 아니며 위 다섯 차트 계약으로 대체됐다. 삭제 대상 saved charts는 `플랜 수요`와 `결과 이용`이며 정본 인벤토리에 포함하지 않는다. Replay는 대시보드의 대체 지표나 별도 민감 화면 패널이 아니며, 허용 핵심 경로에서 수신된 beta 세션의 문제를 조사할 때만 보조적으로 확인한다. Plus 대기 신청 전용 차트도 만들지 않는다.

## 5. Live 검증

- Production beta 검증에서는 100% sampling이므로 허용 핵심 경로를 통과한 한 세션에서 Replay 수신을 확인한다. `/`, `/privacy`, `/terms`, `/login`, `/analyze`, `/betatest`, `/earlybird`, `/mypage`, `/progress/:requestId`, `/result/:requestId`, `/share/:token`을 각각 검증한다.
- Amplitude User Lookup 또는 Debugger에서 이벤트 순서와 Supabase UUID identity를 확인한다. 익명 이벤트가 인증 후 잘못된 이메일·전화번호 identity에 연결되지 않았는지 확인한다.
- 결제 완료 fixture 또는 실제 검증 결제는 고객 화면이 `paid`를 읽은 뒤 `payment_confirmed_viewed`를 한 번만 보내는지 확인한다. 중복 새로고침은 dedupe 계약과 비교한다.
- 각 이벤트 상세의 properties 탭에서 schema에 없는 값이 제거되는지 확인한다.
- 합성 query·hash·request ID·share token으로 허용 경로를 이동하고, 수신된 Replay에서 meta와 batched click·scroll interaction의 page URL이 각각 식별자 없는 정적 경로 템플릿으로만 표시되는지 확인한다. click과 scroll을 실제로 발생시켜 beta 세션에서 interaction이 연결되는지도 확인한다.
- 알 수 없는 경로와 admin·API 경로에서는 Replay가 수신되지 않는지 확인한다. DNT/GPC opt-out 브라우저도 수신되지 않아야 한다.
- 금지 속성 검사: `email`, `phone`, `name`, `instagram`, `username`, `profile`, `bio`, `comment`, `caption`, `image`, `media`, `url`, `token`, `cookie`, `signature`, `body`, `response` 이름이나 실제 민감 값이 event·user properties에 없는지 검사한다. Replay UI에서는 결과·공유 결과·preview의 카드·일반 텍스트·이미지는 보이고 로그인·결제·target/freeform 입력, 연락처, query/token, raw 오류는 보호되는지 확인한다.
- 원장 대조: `payment_confirmed_viewed`는 같은 기간 화면 조회와만 비교하고 매출로 쓰지 않는다. 매출은 accepted webhook/order와 external traffic class로 대조한다. 서버 `analysis_completed` 수는 `analysis_v2` terminal 성공 요청 수와 비교하고, 기존 클라이언트 이벤트와의 차이를 누락량으로 별도 기록한다.
- Replay payload와 UI에서 network·console·performance·document title 수집 및 일반 Analytics autocapture가 활성화되지 않았는지 확인한다.

검증 중 민감 속성이 발견되면 대시보드 작성과 Production rollout을 중단한다. allowlist 또는 caller를 수정하고 잘못 수집된 데이터의 삭제 절차를 Amplitude 프로젝트 관리자와 확인한 뒤 다시 검증한다.

## 6. Rollout과 롤백

`DEMO_ANALYSIS_ENABLED`는 server-only 데모 자격(demo eligibility)만 제어하며 브라우저로 직렬화하거나 Replay gate에 사용하지 않는다. 따라서 값과 관계없이 `/analyze`, `/progress/:requestId`, `/result/:requestId`, `/share/:token`을 포함한 위 허용 핵심 경로는 다른 Replay 조건을 모두 충족하면 수집 후보가 된다. 알 수 없는 경로와 admin·API 경로는 계속 route allowlist 밖에서 차단된다.

Rollout은 로컬 테스트, Vercel Preview 명시 이벤트 검증, 금지 속성·URL canonicalization 검사, Production에 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_ENABLED=true` 및 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_SAMPLE_RATE=1` 설정, Production live 검증 순서로 진행한다. 배포 전에는 Replay UI 수신을 완료된 사실로 기록하지 않으며, 배포 직후 허용 핵심 경로의 beta 세션에서 핵심 funnel 이벤트, canonical route template, batched click·scroll interaction, 마스킹·차단 상태와 제품 흐름을 함께 확인한다.

Replay만 롤백하려면 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_ENABLED=false`와 `NEXT_PUBLIC_AMPLITUDE_SESSION_REPLAY_SAMPLE_RATE=0`을 함께 설정하고 재배포한다. 이 조치는 명시 이벤트 analytics는 유지한다. 반대로 `NEXT_PUBLIC_AMPLITUDE_API_KEY`를 제거하는 것은 전체 analytics kill switch로서 명시 이벤트 전송까지 모두 중단한다. SDK 실패나 key 제거 후에도 로그인·preflight·checkout·결과 화면이 정상 동작해야 한다.
