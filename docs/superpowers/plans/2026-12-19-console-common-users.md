# 운영 콘솔 공통 메뉴(Apify 계정 · 유저) 구현 계획

> 실행: 이 세션에서 직접(Native) 진행. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 두 콘솔 사이드바 하단에 'Apify 계정'·'유저' 공통 메뉴를 두고, 판독기+체리 통합 유저 통계·DB·상세(메모 포함)를 만든다.

**Architecture:** 숫자 정의는 새 RPC 2개(`load_admin_common_user_stats`, `load_admin_common_users`)에 모으고, 서버 모듈
`lib/services/admin/common-users.ts`가 RPC 결과를 zod로 검증·가공한다. 화면은 두 콘솔이 같이 쓰는 컴포넌트로 만든다.

**Tech Stack:** Next.js 16 App Router, React 19, Supabase(Postgres RPC), zod, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-19-console-common-users-design.md`

## Global Constraints

- 운영자 API는 `requireConsoleOperator()` + `privateJson()`(no-store). 쓰기 API는 `isSameOriginMutation` + `isJsonRequest`.
- 새 RPC·테이블은 service_role 전용. `note_analyzer_visit()`만 authenticated.
- 연령 구간은 `CHERRY_AGE_GROUPS`/`cherryAgeGroup`(lib/services/cherry/member-demographics.ts) 그대로.
- KST 일자, 최근 30일, 마지막 지점 = 오늘.
- `app/page.tsx` 마케팅 카피는 건드리지 않는다. 파이프라인 맵 변경 없음.

## Review Focus

1. 두 서비스를 모두 쓴 사람: 전체 합계에서 1명, DB 전체 보기에서 두 줄(사람 칸은 합침).
2. 탈퇴 계정: 이름·연락처 대신 '탈퇴한 유저', 보관된 성별·출생연도 표시, '탈퇴 계정만' 필터 유지.
3. 체리 무료 이용권(grant)·0원 결제는 결제 유저·결제 추이에서 제외, 환불된 결제는 결제 유저에 포함·매출에서는 제외.
4. 주문 감사의 '고객 상세' 링크(`?view=users&tab=table&customerOrderId=`)가 새 DB 탭에서 그 사람 상세를 연다.
5. 방문 기록 실패가 페이지 응답을 막지 않는다(waitUntil, try/catch, 쿠키 10분 throttle).

---

### Task 1: migration
**Files:** Create `supabase/migrations/20261219100000_add_admin_common_users.sql`
- [x] 테이블 `admin_user_memos`, `analyzer_user_visits`(+백필), 함수 `note_analyzer_visit()`, `load_admin_common_user_stats(timestamptz, integer)`, `load_admin_common_users(text, uuid, text, text, boolean, timestamptz, uuid, integer)`
- [x] 운영 DB에 RAISE 롤백 리허설로 문법·결과 확인(적용은 사용자 확인 후)

### Task 2: 서버 모듈 + API
**Files:** Create `lib/services/admin/common-users.ts`, `app/api/admin/common-users/route.ts`, `.../stats/route.ts`, `.../cherry/route.ts`, `.../memos/route.ts`; Test `tests/operations/routes/api/admin/console/common-users-routes.test.ts`
- Produces: `loadCommonUserStats(client, now)`, `loadCommonUsers(client, input)`, `loadCommonUserCherry(userId)`, `listUserMemos/addUserMemo/deleteUserMemo`
- [x] 라우트 테스트: 비운영자 403, scope/search/cursor → RPC 인자, orderId → 고객 한 명, 메모 same-origin·작성자만 삭제

### Task 3: 판독기 방문 기록
**Files:** Modify `proxy.ts`; Create `lib/services/identity/analyzer-visit.ts`
- [x] `shouldNoteAnalyzerVisit(request, deploymentBoundary)` 순수 함수 + 테스트(체리·관리자·API·prefetch 제외, 쿠키 있으면 제외)

### Task 4: 화면
**Files:** Create `app/admin/console/console-common-nav.tsx`, `apify-inventory.tsx`(재고 훅 + 화면), `cherry-console-views.ts`(서버 페이지가 읽는 체리 메뉴 목록), `common-users-view.tsx`(탭 + DB 표), `common-users-stats.tsx`, `common-user-drawer.tsx`, `common-users-data.ts`; Modify `admin-console.tsx`, `cherry-service-console.tsx`, `namchin-waitlist-console.tsx`, `app/admin0min/page.tsx`, `admin-console.css`; Delete `users-view.tsx`, `user-stats-panel.tsx`, `cherry-member-stats.tsx`, `CherryMembersView`
- [x] UI 테스트(`tests/operations/console-table-filters.test.tsx` 갱신): 전체 보기 서비스 컬럼·두 줄, hover '열기' → 상세, customerOrderId 딥링크, 체리 콘솔 공통 메뉴

### Task 5: 검증·정리
- [x] `npx tsc --noEmit --pretty false`, 관련 테스트, 로컬 화면 확인(목업 fetch), 시안 페이지 삭제, 커밋, PR
