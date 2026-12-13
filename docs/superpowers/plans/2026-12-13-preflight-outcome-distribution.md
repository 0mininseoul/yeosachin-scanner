# Preflight 결과 분포 차트 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 운영 콘솔 Preflight 메뉴 상단에 실제 진행된 사전 점검의 결과 분포(아이디 + 결과 중복 제외)를 보여 준다.

**Architecture:** `landing_leads` 집계 RPC → `GET /api/admin/lead-inputs/summary` → `PreflightView` 안 표 위 카드. 결과 키 정규화(수용 한도 코드 통합)와 제외 사유 분류는 SQL, 화면 항목 묶기는 순수 함수.

**Tech Stack:** Supabase PL/pgSQL, Next.js App Router route, React 19, zod, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-preflight-outcome-distribution-design.md`

## Global Constraints

- 제외: 연결 기록 없음 / 결과 기록 없음 / 진행 중 / `preflight_stage = 'request'` 실패 / `QUEUE_UNAVAILABLE`·`PREFLIGHT_EXPIRED`.
- 세는 단위: 필터 적용 후 (대상 아이디, 결과 키) 고유 수. `OVER_PLUS_CAPACITY` → `PLAN_CAPACITY_EXCEEDED`. 코드 없는 실패 → `ANALYSIS_FAILED`.
- 차트는 기간·유저 구분 필터만 따른다. 상태 필터·아이디 검색 무시.
- RPC는 `service_role`만 실행. 응답은 `privateJson`(private, no-store).

## Review Focus

- 선택한 기간에 점검 건이 0건 → 빈 막대 대신 "점검 기록 없음" 문구, 비율 계산에서 0으로 나누지 않음.
- 집계 API 실패 → 카드만 오류·다시 시도, 표는 그대로 동작.
- 필터를 빠르게 바꿈 → 늦게 도착한 이전 응답이 최신 결과를 덮지 않음(요청 순번 확인).
- 모르는 실패 코드 → "그 외 실패"에 코드 그대로 표시.
- 기존 Preflight 표 테스트의 "마지막 요청 = 목록 요청" 가정 유지(카드 effect가 부모 목록 effect보다 먼저 실행).

---

### Task 1: 집계 RPC 마이그레이션

**Files:** Create `supabase/migrations/20261213140000_admin_preflight_outcome_distribution.sql`

**Interfaces — Produces:** `public.load_admin_preflight_outcome_distribution(p_mapping_status TEXT DEFAULT NULL, p_from TIMESTAMPTZ DEFAULT NULL, p_to TIMESTAMPTZ DEFAULT NULL) RETURNS JSONB` → `{ checked: [{ status: 'completed'|'failed', code: text|null, count, inputs }], excluded: [{ reason: 'notRequested'|'noResult'|'processing'|'requestRejected'|'notStarted', count, inputs }] }`. 잘못된 필터는 `ADMIN_PREFLIGHT_DISTRIBUTION_FILTER_INVALID`.

- [ ] 마이그레이션 작성(`STABLE SECURITY DEFINER SET search_path = ''`, REVOKE PUBLIC/anon/authenticated, GRANT service_role).
- [ ] 같은 SELECT를 프로덕션에서 읽기 전용으로 실행 → 기대값: completed 7,894/8,920, TARGET_PRIVATE 3,357/3,840, PLAN_CAPACITY_EXCEEDED 882/1,011, TARGET_NOT_FOUND 703/824, PROVIDER_TEMPORARY_FAILURE 69/78, INTERNAL_ERROR 11/12(시점 차이로 소폭 증가 가능).
- [ ] 커밋.

### Task 2: 조회 API

**Files:** Create `lib/contracts/admin-preflight-distribution.ts`, `app/api/admin/lead-inputs/summary/route.ts`; Modify `lib/services/admin/console-records.ts`; Test `tests/operations/routes/api/admin/console/console-routes.test.ts`

**Interfaces — Produces:** `adminPreflightDistributionSchema`, `type AdminPreflightDistribution`; `loadAdminPreflightDistribution(client: RpcClient, query: { mappingStatus?, from?, to? }): Promise<AdminPreflightDistribution>`.

- [ ] 테스트: 비운영자 403·RPC 미호출 / 모르는 키·`pageSize` 400 / KST 기간·mappingStatus를 `p_mapping_status`·`p_from`·`p_to`로 전달, 응답 그대로·`Cache-Control: private, no-store` / RPC 형식 오류 503.
- [ ] 실패 확인 → 구현 → 통과 → 커밋.

### Task 3: 카드 UI

**Files:** Create `app/admin/console/preflight-distribution.tsx`; Modify `app/admin/console/preflight-view.tsx`, `app/admin/console/admin-console.css`; Test `tests/operations/console-model.test.ts`

**Interfaces — Produces:** `summarizePreflightDistribution(data: AdminPreflightDistribution): { total: number; inputs: number; segments: { key: 'completed'|'private'|'notFound'|'capacity'|'other'; label: string; count: number; detail: { label: string; count: number }[] }[]; excluded: { label: string; count: number }[]; excludedTotal: number }`, `PreflightDistributionCard({ mappingStatus, from, to, refreshVersion })`.

- [ ] 테스트(순수 함수): 항목 순서 완료→비공개→존재하지 않음→수용 한도→그 외, 0건 항목 생략, 그 외 상세는 `FAILURE_LABEL` 라벨(없으면 코드) 건수 내림차순, 제외 0건 사유 생략, 총합.
- [ ] 실패 확인 → 구현(`FAILURE_LABEL`은 preflight-view에서 export) → 통과.
- [ ] `PreflightView`가 `TablePanel` 앞에 카드 렌더, 기간·mapping 전달. 고정 레이아웃에서 카드 `flex: none`.
- [ ] 기존 `tests/operations/console-table-filters.test.tsx` 통과 확인 → 커밋.

### Task 4: 반영

- [ ] `npx tsc --noEmit`, 관련 테스트 3파일, 린트(변경 파일).
- [ ] PR(파이프라인 맵: 변경 없음 — 콘솔 조회 기능) → 독립 리뷰.
- [ ] 격리 workdir에서 이 마이그레이션만 dry-run → push → 원격 이력 확인.
- [ ] main 병합 → Vercel 프로덕션 배포 확인 → 콘솔 숫자 대조.
