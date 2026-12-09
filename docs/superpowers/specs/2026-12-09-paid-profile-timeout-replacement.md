# 유료 프로필 배치: 과금 없는 Apify 시간 초과를 새 실행으로 자동 교체

- 작성: 2026-12-09
- 상태: 승인 대기
- 범위: 유료 v2 워커(`analysis-paid-worker`)의 `track:profiles:batch:N` 수집, Supabase 예약 RPC 1개

## 1. 배경

2026-12-09 Basic 주문 6cbe2b79(요청 93a775a9)의 `track:profiles:batch:1`이 `JOB_ATTEMPTS_EXHAUSTED`로 멈춰 manual_review로 넘어갔다. 운영자 함수(PR #1132)로 직접 복구했다.

- `apify/instagram-profile-scraper` 실행 1개가 5분 동안 멈춘 뒤 TIMED-OUT으로 끝났다. 사용량은 $0이었다(종료 후 1.5분에 정산). 같은 주문의 다른 배치는 1분 안에 끝났다.
- 최근 30일 프로필 배치의 `profile-fallback` 실행은 991건(성공 969, 중단 21, 시간 초과 1)이다. 시간 초과는 이 1건뿐이었지만, 생기면 주문이 반드시 사람 손을 거친다.

## 2. 원인

1. **같은 실행을 계속 다시 붙잡는다.** 워커는 `(request, job, operation_key)`마다 실행 기록을 하나 두고, 시도할 때마다 그 기록을 재사용한다(`analysis_v2_reserve_provider_run_internal`은 행이 있으면 `created=false`). 시간 초과된 실행은 끝난 상태라서 새 실행이 시작되지 않는다.
2. **저장 RPC가 성공한 실행만 받는다.** `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`은 실행 상태가 `succeeded`가 아니면 `ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH`를 낸다.
3. **워커가 이 오류를 조용히 버린다.** `_FENCE_MISMATCH`로 끝나는 코드는 `fence`로 분류되고, 라우트는 `stale_delivery`로 기록한다. 실패 로그도, 새 실행도 없이 리스 만료를 7번 기다린 뒤 주문이 멈췄다(약 87분).

## 3. 방향 비교

| | A. 교체 세대 키 (권장) | B. DB에서 시간 초과 행 은퇴 후 같은 키 재예약 | C. 하위 펜스 전체를 클레임 생존 확인으로 재분류 |
|---|---|---|---|
| 방식 | 시간 초과된 실행은 그대로 두고, 배치에 새 operation_key(세대 1, 2)로 새 실행을 예약 | 운영자 함수(#1132)처럼 시간 초과 행과 종료된 어드미션 리스를 보관 테이블로 옮기고 삭제한 뒤 같은 키로 다시 예약 | 하위 RPC가 FENCE_MISMATCH를 내도 잡 클레임이 살아 있으면 재시도 실패로 기록 |
| 실행 기록 | 추가만 함. 비용·정산 기록이 그대로 남음 | 실행 원장에서 행이 빠짐. 비용 화면·정산이 보관 테이블까지 합쳐야 맞음 | 해당 없음 |
| 저장·재시도 RPC | 변경 없음(이미 아무 `profile-fallback:` 키를 받음) | 변경 없음 | 변경 없음 |
| 새 DB 권한 | 없음. 기존 예약 RPC에 상한 검사만 추가 | 워커가 원장 행을 지우는 새 RPC 필요 | 없음 |
| 위험 | 낮음. 영향은 "배치 체크포인트 없음 + 이전 프로필 실행 있음"일 때만 | 중간. 워커 경로에 삭제 권한이 생김 | 높음. 모든 펜스 처리가 바뀜 |
| 가시화 | 저장 전 실행 상태를 확인해 명시 코드로 실패 | 같음 | 일반적이지만 범위가 넓음 |

A를 권장한다. C의 일반화는 이번에 하지 않고, 대신 `stale_delivery` 로그에 원래 펜스 코드를 남겨 다음에 같은 종류가 생기면 바로 보이게 한다(4.5).

## 4. 권장 설계 (A)

### 4.1 적용 대상

다음을 모두 만족하는 요청의 `track:profiles:batch:N`만 교체한다.

- 일반 유료 Earlybird 직행 경로: 매출 테스트(`isRevenueCostLedgerRequest`)가 아님, 쿠폰 재생·Vertex 사고 복구·보존된 중단 프로필 계약·지정 Basic 부족분 복구(batch 2)가 아님.
- operation 종류가 `profile-fallback`(대상 프로필 `target-profile`은 제외).

### 4.2 세대 선택 (워커)

배치를 시작할 때, 체크포인트를 읽기 전에 세대를 고른다.

1. 기본 키(세대 0)는 지금과 같다: `profile-fallback:` + 사용자명 목록 해시.
2. 세대 n의 실행 기록을 읽는다(`load_analysis_v2_provider_run`).
   - 없음 / 실행 중 / 성공 → 이 세대를 쓴다(새로 시작, 재개, 또는 저장된 결과 사용).
   - 교체 가능한 종료 상태(4.6 질문 1)이면 사용량을 확인한다.
     - 미정산이면 워커가 그 자리에서 Apify 실행을 읽어 정산 RPC를 호출한다(정산 스윕과 같은 인증 경로, 종료 30초 후부터). 아직 안 되면 `ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY`(기존 일시 코드)로 다음 시도를 기다린다.
     - $0이고 교체 횟수가 상한(4.6 질문 2) 안이면 세대 n+1로 넘어간다.
     - 과금됐거나 상한을 넘으면 `ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED`로 즉시 실패한다(기존 코드, 외부 서비스 실패 분류, 운영자 알림).
3. 세대 n(≥1)의 키 = `profile-fallback:` + sha256(`profile-fallback-replacement-v1`, 세대 0 키, n). 입력 해시(사용자명 목록)는 세대 0과 같다. 같은 DB 상태에서는 항상 같은 세대를 고르므로, 체크포인트 저장 뒤 재시도해도 같은 키로 저장분을 읽는다.

새 키는 새 어드미션 리스를 받는다. 동시 실행 예산(`paid:apify:secondary`)과 실행당 최대 과금(`maxChargeUsd`)은 그대로 적용된다.

### 4.3 DB 상한 검사 (`analysis_v2_reserve_provider_run_internal`)

워커 버그로 무제한 실행이 생기지 않도록 예약 RPC에 검사를 넣는다. 조건이 맞을 때만 동작하고, 그 외 예약은 지금과 같다.

- 대상: 새 행을 만들 때, `job_key`가 `track:profiles:batch:N`, 키가 `profile-fallback:`, 같은 배치에 `profile-fallback:` 행이 이미 있고, 배치 체크포인트(`analysis_v2_profile_fetch_batches`)가 없음.
- 허용 조건(전부 만족):
  - 기존 `profile-fallback:` 행이 모두 `apify/instagram-profile-scraper`, 교체 가능한 상태, 실행 ID·종료 시각 있음, 정산됨, 사용량 $0.
  - 기존 행 수 n이 상한 이하이고, 새 키가 세대 0 키로 계산한 세대 n 키와 정확히 같음.
  - 입력 해시·Actor·자격 슬롯·최대 과금이 세대 0과 같음.
- 위반 시 `ANALYSIS_V2_PROFILE_REPLACEMENT_RUN_FORBIDDEN`. 이 코드는 Apify 호출 콜백을 그대로 통과해 워커에서 계약 위반(`contract_drift`)으로 즉시 실패한다.
- 체크포인트가 이미 있는 배치의 추가 실행(지정 Basic 부족분 보완 등 기존 흐름)은 검사하지 않는다.

### 4.4 저장 전 실행 상태 확인 (가시화)

배치 결과가 전부 실패일 때만, 저장 RPC를 부르기 전에 실행 기록 상태를 읽는다(정상 배치는 추가 호출 없음).

- `succeeded`가 아니면 저장하지 않는다.
  - 4.1 대상이고 교체 가능한 상태(`timed_out`·`failed`)이면 `ANALYSIS_V2_PROFILE_PROVIDER_RUN_RETRYABLE_OUTCOME`(신규, 일시 오류 → 재시도, 다음 시도가 4.2로 교체)
  - 아직 실행 중(`starting`·`running`)이면 같은 일시 코드로 다음 시도에서 그 실행을 이어받는다. Apify 어댑터는 종료 상태를 먼저 저장한 뒤 결과를 돌려주므로 실제로는 거의 생기지 않는다.
  - 그 외(`aborted`·`rejected`, 또는 대상 프로필·매출 테스트·지정 복구처럼 4.1 비대상)는 `ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED`로 즉시 실패한다(지금은 7번 조용히 소진). `aborted`를 일시 코드로 두면 다음 시도가 같은 키를 다시 골라 소진까지 반복하므로 명시 실패로 둔다(독립 리뷰 지적 반영).
- 실행이 성공했는데 결과가 전부 실패인 경우(전원 없는 계정 등)는 지금처럼 저장한다.

### 4.5 펜스 원인 로그와 정산 지연 로그

`AnalysisV2JobFenceError`에 원래 코드(예: `ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH`)를 담고, 라우트의 `stale_delivery` 로그에 `fenceSourceCode`로 남긴다(로그 필드 이름은 `fence_source_code`, 등록된 오류 코드만 기록). 처리 방식(버림)은 그대로다.

워커가 그 자리에서 정산하지 못하면(4.2) `analysis_v2.provider_usage_reconcile_deferred` 경고 로그에 요청·작업 키와 정산 실패 사유(`failure_reason`, 정산 스윕의 사유 목록)를 남긴다. 원격 상태 불일치처럼 오래가는 원인도 일시 코드로 재시도하다 소진될 수 있으므로, 이 로그로 원인을 바로 볼 수 있게 한다.

운영 참고: 이 변경 뒤 과금된 실패나 3번째 실패로 멈춘 배치에는 실행 기록이 2~3건 남는다. 수동 재개 함수 `resume_paid_profile_batch_after_unbilled_timeout_v1`(#1132)은 배치당 실행 기록 1건을 전제로 하므로 이런 배치에는 쓸 수 없다. 이런 배치를 다시 살리는 운영 도구는 이번 범위가 아니며, 필요하면 후속 작업으로 만든다.

### 4.6 결정이 필요한 질문

1. **교체 대상 상태**: `timed_out`만 할까, `failed`(Actor 오류 종료)도 $0이면 같이 교체할까? 저장 RPC가 막히는 방식이 같아서 둘 다 권장한다. `aborted`는 우리 쪽 정리 경로가 쓰므로 제외한다.
2. **교체 횟수 상한**: 배치당 2번(총 3번 실행) 권장. 시간 초과 한 번에 5분과 잡 시도 1~2회를 쓰므로 7회 안에 2번이 현실적인 상한이다.
3. **과금된 시간 초과**: 권장은 즉시 실패(운영자 알림)다. 교체를 허용하면 배치당 최대 $0.078이 더 든다.
4. **즉시 정산**: 워커가 직접 정산하지 않으면 5분 주기 스윕을 기다리느라 잡 시도 2~4회를 쓴다. 포함을 권장한다.

## 5. 변경 파일

- `lib/services/analysis/v2-collection-executors.ts`: 세대 선택, 저장 전 상태 확인
- `lib/services/analysis/v2-provider-lifecycle.ts`: 실행 1건 즉시 정산 함수(기존 스윕 로직 재사용)
- `lib/services/analysis/v2-worker.ts`, `v2-worker-error-codes.ts`, `failure-categories.ts`: 신규 코드 등록·분류, 펜스 원인 전달
- `lib/services/analysis/v2-job-store.ts`, `app/api/analysis/v2/worker/route.ts`: 펜스 원인 로그
- `supabase/migrations/<새 버전>_replace_unbilled_timed_out_profile_runs.sql`: 4.3 검사(prod 현재 본문 + 검사 블록, 권한 유지)
- `lib/services/admin/pipeline-map.ts`: '공개 프로필 수집' 실패 처리 문구
- 테스트: 기존 `tests/analysis/execution/v2-collection-executors.test.ts`, `tests/analysis/providers/v2-provider-lifecycle.test.ts`, 워커 분류 테스트에 사례 추가

## 6. 배포 순서

1. 마이그레이션: prod 롤백 리허설(DO + RAISE, 허용·거부 사례 탐침) → 원격 버전 전체 placeholder + 새 파일 1개의 격리 workdir → 단일 파일 dry-run → push → 기록·본문·권한 확인. 현재 워커는 교체 키를 쓰지 않으므로 먼저 적용해도 동작이 바뀌지 않는다.
2. 유료 워커: main 병합 커밋으로 트래픽 없는 후보 리비전 → 설정 동일성 확인(이미지 외 동일) → 그 리비전으로 승격. main-5d93595보다 과거로 롤백하지 않는다.
3. 진행 중인 주문은 건드리지 않는다. 새 동작은 다음 시도부터 해당 조건에서만 작동한다.

## 7. 수용 기준

- 세대 0이 $0 시간 초과로 끝난 배치는 다음 시도에서 세대 1 키로 새 실행을 예약·시작하고, 성공하면 그 키로 체크포인트를 저장한다.
- 재시도 시 같은 세대를 다시 고르고 저장된 체크포인트를 읽는다.
- 미정산이면 즉시 정산 후 교체하고, 정산 불가면 일시 코드로 기다린다.
- 과금된 시간 초과, 상한 초과, 대상 외 요청은 명시 코드로 실패하며 `stale_delivery`로 남지 않는다.
- DB 검사는 잘못된 세대 키, 과금·미정산 이전 실행, 상한 초과, 다른 입력 해시를 거부하고, 체크포인트가 있는 배치의 기존 흐름은 그대로 허용한다(prod 리허설로 확인).
- 관련 기존 테스트와 타입체크 통과, 파이프라인 맵 테스트 통과.
