# 운영 콘솔 Preflight 결과 분포 차트

작성 2026-12-13 · 한국어 원본 · 작은 변경(짧은 설계)

## 목적

위장여사친판독기 운영 콘솔 `Preflight` 메뉴(`/admin0min?view=preflight`) 상단에서, 사전 점검을 **실제로 진행한** 입력이 어떤 결과로 끝났는지 한눈에 본다: 완료 / 비공개 계정 / 존재하지 않는 계정 / 수용 한도 초과 / 그 외 실패.

## 확인된 현재 상태

- 표는 `load_admin_lead_inputs` RPC가 커서로 25건씩 주는 목록이라 전체 분포를 계산할 수 없다. 집계 RPC가 따로 필요하다.
- 결과는 `landing_leads`(대상 입력, `input_context = 'target'`)의 `preflight_status / preflight_stage / preflight_error_code`에 남아 있다. 원본 `analysis_preflights` 행은 대부분 정리돼 있어 이 컬럼만 근거로 쓴다.
- 2026-12-13 프로덕션 전체, 입력 건수 기준(읽기 전용 조회): 완료 8,920 · 비공개 3,840 · 수용 한도 초과 1,011(`PLAN_CAPACITY_EXCEEDED` 1,007 + `OVER_PLUS_CAPACITY` 4) · 존재하지 않음 824 · 수집 업체 일시 오류(프로필 단계) 78 · 내부 오류 12. 제외 대상: 연결 기록 없음 7,232 · 요청 단계 차단 365 · 큐 미가용 672 · 완료 전 만료 834 · 결과 기록 없음 37.
- 같은 아이디 + 같은 결과 중복 제외 시: 완료 7,894 · 비공개 3,357 · 수용 한도 초과 882 · 존재하지 않음 703 · 수집 업체 일시 오류 69 · 내부 오류 11 (합계 12,916). 제외: 연결 기록 없음 6,301 · 점검 미시작(장애) 973 · 요청 단계 차단 345 · 결과 기록 없음 29. 건수는 약 12% 줄지만 비율은 0.5%p 안쪽으로만 바뀐다(완료 60.7% → 61.1%). 중복은 대부분 같은 사람의 재시도다(아이디 + 입력자 기준 완료 8,094).

## "실제 사전 점검을 진행하지 않은 건" 정의 (사용자 결정 2026-12-13, A안)

아래는 분포에서 빼고, 차트 아래 한 줄에 사유별 건수로만 적는다.

| 제외 사유 | 조건 |
|---|---|
| 연결 기록 없음 | `source_preflight_id IS NULL AND preflight_status IS NULL` |
| 결과 기록 없음 | `source_preflight_id IS NOT NULL AND preflight_status IS NULL` |
| 진행 중 | `preflight_status = 'processing'` |
| 요청 단계 차단 | `preflight_status = 'failed' AND preflight_stage = 'request'` |
| 점검 미시작(장애) | `preflight_status = 'failed' AND preflight_error_code IN ('QUEUE_UNAVAILABLE', 'PREFLIGHT_EXPIRED')` — 12/2~12/3 장애. 큐에 못 넣었거나 결과 없이 만료돼 계정 판정이 없다. |

나머지 `completed`·`failed`가 분포에 들어간다.

## 분포 항목

| 항목 | 코드 |
|---|---|
| 완료 | `preflight_status = 'completed'` |
| 비공개 계정 | `TARGET_PRIVATE` |
| 존재하지 않는 계정 | `TARGET_NOT_FOUND` |
| 수용 한도 초과 | `PLAN_CAPACITY_EXCEEDED`, `OVER_PLUS_CAPACITY` |
| 그 외 실패 | 위에 없는 모든 실패 코드(현재 수집 업체 일시 오류 78, 내부 오류 12). 범례에 코드별 라벨·건수를 풀어 적는다. 새 코드가 생겨도 자동으로 여기 들어간다. |

## 접근 방식

1. **집계 RPC + 전용 조회 API + 표 위 카드 (선택, 유일하게 합리적인 방식)**
2. 표 데이터를 클라이언트에서 모두 받아 세기 — 최대 50건 페이지로 1.5만 건 이상을 받아야 해서 제외.
3. 기존 목록 응답에 집계를 끼워 넣기 — 스크롤로 다음 페이지를 받을 때마다 전체 집계를 다시 돌리고, 페이지 계약과 집계가 묶여서 제외.

## 설계

- **DB**: `public.load_admin_preflight_outcome_distribution(p_mapping_status TEXT, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ) RETURNS JSONB`. `STABLE SECURITY DEFINER SET search_path = ''`, 입력 검증은 목록 RPC와 같은 값 집합. `PUBLIC/anon/authenticated` 권한 회수, `service_role`만 실행. 반환: `{ checked: [{ status: 'completed' | 'failed', code: text | null, count, inputs }], excluded: { notRequested, noResult, processing, requestRejected, notStarted } }` — `count`는 아이디 + 결과 중복 제외 건수, `inputs`는 원래 입력 건수, 제외 사유도 중복 제외 건수. 테이블·인덱스 변경 없음(대상 입력 약 2.4만 행 순차 집계).
- **API**: `GET /api/admin/lead-inputs/summary?mappingStatus=&from=&to=` — `requireConsoleOperator`, `privateJson`, 모르는 쿼리 키는 400(기존 목록 라우트와 같은 파서 규칙).
- **화면**: `PreflightView`에서 `TablePanel` 위에 카드 하나. 제목 "사전 점검 결과 분포", 총 "점검 N건", 가로 100% 막대(항목 5개까지) + 항목별 색·라벨·건수·비율 범례, 아래 한 줄 "제외 N건 · 연결 기록 없음 a · 요청 단계 차단 b · 점검 미시작(장애) c · 결과 기록 없음 d · 진행 중 e"(0건 사유는 생략). 로딩·오류는 기존 `Loading`/`ErrorNotice`. 고정 레이아웃에서 카드는 자기 높이만 쓰고 표가 나머지를 채운다.
- **필터 연동**(내 판단): 표의 **기간**과 **유저 구분** 필터를 그대로 따른다. 상태 필터와 아이디 검색은 분포 자체를 나누는 기준이거나 한 계정 조회라서 차트에는 적용하지 않는다. 상단 새로고침 버튼으로 함께 다시 불러온다.
- **세는 단위**(사용자 결정 2026-12-13): **같은 대상 아이디 + 같은 결과는 1건**으로 센다. 누가 입력했는지는 따지지 않는다. 결과 키는 분포 항목 기준이며 수용 한도 두 코드는 하나로 보고, 그 외 실패는 코드별로 본다. 같은 아이디가 다른 결과로 끝났으면(예: 비공개 → 이후 완료) 각 항목에 1건씩 들어간다. 중복 제거는 필터(기간·유저 구분)를 적용한 뒤의 행에서 한다. 제외 줄도 같은 규칙(아이디 + 제외 사유)으로 센다.
- 표의 행 수와 맞춰 볼 수 있게 제목 옆에 원래 입력 건수를 작게 함께 적는다: "점검 12,916건 · 중복 제외 전 입력 14,685건".

## 비목표

- 범례 클릭으로 표 필터링, 일별 추이 차트, 실패 코드별 표 필터 추가.
- 기존 목록·개요 차트·Preflight 상태 필터 동작 변경.

## 검증

- 마이그레이션 전: RPC 본문과 같은 SELECT를 프로덕션에서 읽기 전용으로 돌려 위 숫자(중복 제외 전·후)와 맞는지 확인.
- 기존 `tests/operations/routes/api/admin/console/console-routes.test.ts`에 새 라우트(권한 403, 잘못된 쿼리 400, RPC 응답 매핑) 추가. 타입체크.
- 프로덕션 마이그레이션은 격리 workdir + dry-run + allowlist로 이 파일 하나만 적용 후 이력 확인. 배포 후 콘솔에서 분포가 위 숫자와 일치하는지 확인.
- 파이프라인 맵: 분석 프로세스를 바꾸지 않는 콘솔 조회 기능이라 변경 없음(PR 설명에 기재).
