# Groble 얼리버드 사전 구매 운영 인수인계

## Groble 대시보드 입력값

기존에 등록된 Basic·Standard·Plus 결제창과 새로 만드는 Pro 결제창을 사용한다.

| 설정 | Basic | Standard | Plus | Pro |
|---|---|---|---|---|
| 정가 | 10,900원 | 20,900원 | 34,900원 | 49,900원 |
| 얼리버드 결제액 | 3,900원 | 6,900원 | 10,900원 | 14,900원 |
| 표시 할인율 | 64% | 67% | 69% | 70% |
| 진입 페이지 | `https://yeosachin.com/analyze?plan=basic` | `https://yeosachin.com/analyze?plan=standard` | `https://yeosachin.com/analyze?plan=plus` | `https://yeosachin.com/analyze?plan=pro` |
| 이동 페이지 | `https://yeosachin.com/earlybird?plan=basic` | `https://yeosachin.com/earlybird?plan=standard` | `https://yeosachin.com/earlybird?plan=plus` | `https://yeosachin.com/earlybird?plan=pro` |

Plus는 팔로워·팔로잉 중 하나가 800명을 넘고 둘 다 1,200명 이하인 계정에 판매한다. 서버의 Plus 결제 수락 한도는 10건이다. 판매 설정도 같은 한도로 설정한다.

Pro는 판매 중이다. 팔로워·팔로잉 중 하나가 1,200명을 넘고 둘 다 1,500명 이하인 계정에 판매한다. 서버의 Pro 결제 수락 한도도 10건이며 판매 설정도 같은 한도로 설정한다. Pro 결제창의 상품 ID와 결제창 주소는 Vercel 환경변수에만 넣고 저장소 파일에는 적지 않는다.

Webhook URL은 `https://yeosachin.com/api/webhooks/groble`이며 `payment.completed`, `payment.cancel_requested`, `payment.refunded`를 구독한다.

Groble의 현재 공식 가이드를 기준으로 결제창 주소는 `https://groble.im/payment/{결제창 주소}` 형식을 사용한다. 진입 페이지는 결제창을 닫거나 뒤로 갈 때 돌아오는 판매 페이지이고, 이동 페이지는 완료 화면 버튼의 목적지일 뿐 결제 증명이 아니다.

- [결제창 연동 가이드](https://www.groble.im/help/guides/payment-module)
- [Webhook 연동 가이드](https://www.groble.im/help/guides/webhook)
- [Webhook 이벤트 명세](https://www.groble.im/help/guides/webhook-events)

## 서버 환경변수

다음 값은 모두 서버 전용이다. `NEXT_PUBLIC_` 접두사를 붙이거나 실제 값을 커밋하지 않는다.

```dotenv
GROBLE_BASIC_PRODUCT_ID=<Basic webhook content.id>
GROBLE_STANDARD_PRODUCT_ID=<Standard webhook content.id>
GROBLE_BASIC_PAYMENT_ADDRESS=<Basic 결제 URL의 payment/ 뒤 주소>
GROBLE_STANDARD_PAYMENT_ADDRESS=<Standard 결제 URL의 payment/ 뒤 주소>
GROBLE_PLUS_PRODUCT_ID=<Plus webhook content.id>
GROBLE_PLUS_PAYMENT_ADDRESS=<Plus 결제 URL의 payment/ 뒤 주소>
GROBLE_PRO_PRODUCT_ID=<Pro webhook content.id>
GROBLE_PRO_PAYMENT_ADDRESS=<Pro 결제 URL의 payment/ 뒤 주소>
GROBLE_WEBHOOK_SECRET=<Groble webhook secret>
GROBLE_WEBHOOK_PREVIOUS_SECRET=<키 교체 기간에만 이전 secret>
GROBLE_CHERRY_WEBHOOK_SECRET=<체리 스토어 웹훅 secret: 같은 URL로 오는 체리 스토어 서명용>
```

상품 ID끼리, 결제창 주소끼리는 플랜 사이에서 겹치면 안 되며(같은 값을 두 플랜에 쓰지 않는다) 영문, 숫자, `_`, `-`만 허용한다. 상품 ID는 webhook `content.id` 검증에만 사용하고, 결제창 주소는 URL 생성에만 사용한다. Webhook secret 교체 중에는 현재 서명과 이전 서명을 각각 공식 헤더로 검증하고, 교체가 끝나면 이전 secret을 제거한다.

Pro를 열 때는 Vercel 환경 변수에 `GROBLE_PRO_PRODUCT_ID`와 `GROBLE_PRO_PAYMENT_ADDRESS`를 함께 설정하고, 두 값이 Basic·Standard·Plus의 상품 ID·결제창 주소와 겹치지 않는지 확인한 뒤 재배포한다. 한쪽만 설정하거나 다른 플랜과 같은 값을 쓰면 Pro뿐 아니라 모든 플랜의 Groble 설정 읽기가 실패한다. 실제 상품 ID와 결제창 주소는 이 문서나 저장소에 적지 않는다.

## 배포 순서

이 문서는 순서만 정의한다. 사용자 승인 전에는 아래 배포와 실제 결제를 수행하지 않는다.

1. Groble의 기존 두 상품이 Basic 9,900원/Standard 19,900원이고 상품별 재고가 10건인지 읽기 전용으로 다시 확인한다. 가격은 소유자가 직접 변경하므로 자동화나 이 저장소에서 수정하지 않는다.
2. 운영 환경의 다섯 가지 필수 서버 전용 값과, 필요한 경우 이전 webhook secret을 비밀 관리 시스템에 설정한다.
3. `20260717140000_add_groble_earlybird_presale.sql` forward migration을 먼저 적용한다.
4. checkout 쓰기를 제한한 maintenance window에서 아래 전화번호 매칭 migration 게이트를 통과한 뒤 6개 파일을 순서대로 적용한다.
5. migration 적용 후 DB schema, 12개 인자 finalizer와 9개 인자 호환 wrapper의 signature, service-role ACL을 확인한다.
6. 애플리케이션 코드를 배포한다. 롤링 배포 중 이전 인스턴스는 9개 인자 wrapper를 계속 사용한다.
7. Groble에 위 진입 페이지, 이동 페이지, 이동 버튼 문구, webhook URL과 이벤트를 설정한다.
8. 승인된 별도 점검 창에서 서명 검증, 멱등 재전송, Basic/Standard 상태 복원을 확인한다.

가격 v2 배포에서는 `20260724230000_update_earlybird_pricing_v2.sql`을 애플리케이션보다 먼저 적용한다. 이 expand migration은 롤링 배포 동안 기존 v1 인스턴스의 정확한 v1 checkout만 허용한다. 새 v2 코드가 아직 주문이 없는 v1 preflight를 받으면 `EARLYBIRD_PRICING_REFRESH_REQUIRED`로 명시적으로 다시 점검하게 한다. 이미 발급된 v1 `payment_pending` 주문은 같은 주문과 결제창을 재사용하며 `pricing_version`과 `expected_amount_krw`를 바꾸지 않는다. `paid`/`cancelled` 주문과 webhook 감사 이력도 백필하거나 수정하지 않는다.

가격 v3 배포에서는 `20260803200000_update_earlybird_pricing_v3.sql`을 애플리케이션보다 먼저 적용한다. 새 v3 checkout은 Basic 990원/Standard 1,990원을 immutable snapshot으로 기록한다. 기존 v1/v2 `payment_pending` 주문은 같은 주문과 결제창을 재사용하며 금액·버전을 바꾸지 않는다. 아직 주문이 없는 v1/v2 preflight는 `EARLYBIRD_PRICING_REFRESH_REQUIRED`로 새 snapshot을 받는다.

가격 v4 배포에서는 `20260812120000_update_earlybird_pricing_v4.sql`을 애플리케이션보다 먼저 적용한다. 새 v4 checkout은 Basic 1,990원/Standard 2,990원을 immutable snapshot으로 기록한다. 기존 v1/v2/v3 `payment_pending` 주문은 같은 주문과 결제창을 재사용하며 금액·버전을 바꾸지 않는다. 아직 주문이 없는 v1/v2/v3 preflight는 `EARLYBIRD_PRICING_REFRESH_REQUIRED`로 새 snapshot을 받는다.

가격 v5 배포에서는 `20260812122517_update_earlybird_pricing_v5.sql`을 애플리케이션보다 먼저 적용한다. 새 v5 checkout은 Basic 9,900원/Standard 19,900원을 immutable snapshot으로 기록한다. 기존 v1/v2/v3/v4 `payment_pending` 주문의 금액·버전은 바꾸지 않는다. 기존 기대금액이 현재 결제액 이상인 주문만 같은 결제창을 재사용하고, 현재 결제액보다 낮은 주문은 `EARLYBIRD_CHECKOUT_ACTIVE_PENDING_LINEAGE:STALE_PRICING_LINEAGE`로 차단한다. 아직 주문이 없는 v1/v2/v3/v4 preflight는 `EARLYBIRD_PRICING_REFRESH_REQUIRED`로 새 snapshot을 받는다.

배포 후 실제 결제를 만들지 않고 Basic/Standard checkout 응답의 `https://groble.im/payment/...` 링크가 안전한 seller reference를 포함하는지만 읽기 전용 회귀 검증한다. Groble 대시보드나 상품 설정은 이 검증에서 변경하지 않는다.

롤백은 코드를 먼저 이전 버전으로 돌린 뒤 접수를 중단한다. 이미 생성된 주문·결제 감사 행은 삭제하지 않는다. forward migration의 테이블을 되돌리는 파괴적 migration은 만들지 않는다.

## 전화번호 매칭 migration 게이트

Supabase CLI v2.102.0은 각 migration 파일 전체를 하나의 implicit transaction으로 실행한다. no-transaction 지시자와 `CREATE INDEX CONCURRENTLY`를 migration 안에서 사용하지 않는다. 따라서 다음 파일 경계를 유지한다.

| 순서 | migration | transaction 범위와 lock 의미 |
|---|---|---|
| 1 | `20260719131000_add_groble_phone_matching.sql` | 사용자 전화번호의 Kakao REST 검증 출처와 DB 검증 시각, 주문의 매칭 정책과 불변 snapshot column, `NOT VALID` check, 정규화 helper와 trigger를 추가한다. 기존 주문만 `legacy_email`로 분류하고, 이후 모든 INSERT는 24시간 이내의 `kakao_rest_api` 검증을 `verified_kakao_phone` snapshot으로 강제한다. 기존 checkout body는 application role에서 실행할 수 없는 내부 이름으로 바꾸고, bounded 상품 검증 후 product lock을 먼저 잡아 그 body로 위임하는 Phase 1 bridge를 설치한다. |
| 2 | `20260719131100_activate_groble_phone_checkout.sql` | checkout RPC와 service-role ACL만 교체한다. 새 RPC는 bounded 입력 검증 뒤 namespaced product lock, user lock 순서로 획득하고, 24시간 이내에 Kakao REST로 검증된 전화번호만 snapshot하며 raw 전화번호나 이메일로 fallback하지 않는다. |
| 3 | `20260719131200_backfill_groble_phone_matching.sql` | 출처가 완전하지 않은 normalized 전화번호를 제거하고 검증된 normalized 중복이 있으면 전체 transaction을 중단한다. legacy raw 전화번호를 승격하거나 주문에 전화번호를 백필하지 않는다. |
| 4 | `20260719131300_validate_groble_phone_matching.sql` | 사용자 provenance와 주문 매칭 snapshot을 포함한 check validation, 3개의 일반 index build만 수행한다. 인덱스의 write-blocking lock을 1번 ACCESS EXCLUSIVE transaction과 분리한다. |
| 5 | `20260719131400_activate_groble_phone_finalization.sql` | 12개 인자 finalizer, 9개 인자 호환 wrapper, refund RPC와 grant만 교체한다. finalizer는 주문의 불변 정책에 따라 검증 전화번호 또는 legacy 이메일만 사용한다. wrapper는 입력 검증 후 payment, namespaced product, 정렬된 user lock 순서로 직렬화하며 user set에 기존 payment ID 주문 owner, 같은 상품의 verified owner, 이메일 후보를 모두 포함한다. |
| 6 | `20260719131500_stop_persisting_groble_buyer_contacts.sql` | 기존 구매자 연락처를 삭제하고 주문·웹훅 이벤트의 호환 컬럼을 old/new writer 모두에서 NULL로 강제하는 `BEFORE INSERT OR UPDATE` fence를 설치한다. 컬럼은 롤링 배포 호환성을 위해 즉시 drop하지 않는다. |

원격에 적용된 head `20260719120000_add_profile_provider_canary_journal.sql` 다음의 일반(ordinary) migration push는 다음 release gate를 모두 통과해야 한다.

이 exact-six 검사는 pre-rollout freeze gate이며 production에서 위 6개 migration이 모두 적용되었다고 확인되기 전까지 유지한다. 기준선 뒤에 다른 migration이 하나라도 merge되면 feature 앞·뒤 위치와 무관하게 drift로 중단한다. 여섯 파일의 production 적용 확인 뒤에만 현행 migration history에 맞게 이 contract와 gate를 reconcile하거나 retire한다.

**2026-07-19 reconcile 완료.** 위 6개 migration이 production에 모두 적용된 것을 읽기 전용 history 비교로 확인했다. 따라서 exact-six freeze는 해제하고, contract는 여섯 파일이 기준선 직후에 표와 같은 순서로 연속해 존재하는지만 고정한다. 기준선 뒤에 추가되는 ordinary migration은 아래 1~8단계 release gate를 그대로 따르는 조건으로 허용한다. 이 reconcile 시점의 적용 head는 `20260719160000_add_landing_leads.sql`이다.

이 reconcile 이후 2026-07-19 hotfix migration 1건이 추가되었다. 아래 1~8단계를 적용할 때는 이 절 마지막의 hotfix 항목을 함께 읽는다.

1. 읽기 전용 확인으로 `npx supabase migration list --linked`를 실행하고 local/remote history를 비교한다.
2. 적용 전 일반 push 미리보기로 `npx supabase db push --dry-run`를 실행한다.
3. dry-run 출력은 정확히 위 6개 migration만 표시하고 예상하지 않은 파일이 없어야 하며, 순서도 표와 일치해야 한다.
4. history drift, 파일 불일치, 추가 파일, 순서 차이가 하나라도 있으면 중단하고 적용하지 않는다.
5. drift가 없고 아래 사전 조회와 0 active writer 조건이 충족된 후, 운영 책임자가 maintenance gate에 명시적 운영 승인을 내려야 한다. 승인 없이는 apply하지 않는다.
6. 승인된 maintenance window에서만 일반 apply 명령 `npx supabase db push`를 실행한다.
7. apply가 완료된 후 DB schema와 RPC signature, service-role ACL을 검증한다.
8. 이 검증이 모두 통과한 다음에만 application을 배포한다.

`--include-all`은 절대 사용하지 않는다. DB migration은 application 배포 전에 먼저 적용한다. migration 적용 후 DB schema, RPC signature, service-role ACL을 검증한 다음 application을 배포한다. 이 개발 작업에서는 승인된 운영 절차를 문서화만 하며 `npx supabase db push`를 실행하지 않는다.

여섯 파일은 모두 `lock_timeout = '5s'`와 `statement_timeout = '2min'`으로 제한한다. 1번이 커밋될 때 기존 주문만 `legacy_email`로 고정되고, 이후 모든 주문 INSERT는 RPC 버전과 무관하게 trigger를 통과한다. INSERT 순간 사용자의 Kakao REST 검증 시각이 24시간을 넘었거나 provenance가 불완전하면 `CHECKOUT_PHONE_REQUIRED`로 중단하며, caller가 제공한 주문 매칭 값을 신뢰하지 않는다. 이전 사용자 writer가 검증 시각 없이 raw 전화번호를 바꾸면 DB trigger가 normalized 값과 provenance를 제거한다. 3번은 legacy raw 전화번호나 기존 주문을 전화번호 후보로 승격하지 않는다. 생성된 주문의 정책, normalized 전화번호, 출처, 검증 시각은 UPDATE할 수 없다. 6번의 별도 fence는 연락처 호환 컬럼에만 INSERT·UPDATE 모두 적용된다.

### 2026-07-19 hotfix: 정규화 helper의 service_role EXECUTE 복구

추가로 적용할 파일은 `20260719170000_restore_groble_phone_normalizer_service_role_execute.sql` 1개다.

위 1번 migration이 `public.users`에 `users_phone_number_provenance_check`를 추가하면서, 같은 파일에서 정규화 helper의 EXECUTE를 `service_role`에서까지 회수했다. CHECK 제약은 SECURITY DEFINER 경계 없이 DML을 실행한 role로 평가되고 Postgres는 이 제약의 OR 분기를 단축 평가하지 않는다. 그 결과 `service_role`의 `public.users` 쓰기가 provider와 전화번호 유무를 가리지 않고 전부 42501로 실패했다. `/auth/callback`의 카카오 프로필 동기화뿐 아니라 `/api/user/me`의 사용자 행 생성·갱신도 함께 막혔고, 얼리버드 Basic 결제의 `CHECKOUT_PHONE_REQUIRED`는 그 2차 증상이다.

위 3번 항목의 "정확히 6개"는 완료된 rollout에 대한 기준이다. 이 hotfix를 적용할 때 dry-run 출력은 위 1개 파일만 표시해야 하며, 그 밖의 파일이 보이면 중단한다. 나머지 단계는 그대로 따른다. 이 파일은 권한 부여 한 줄뿐이라 테이블을 잠그지 않지만 timeout 제한은 동일하게 둔다.

7번 검증은 다음 읽기 전용 조회로 수행한다. 개인정보 값은 조회하지 않는다.

```sql
SELECT pg_catalog.has_function_privilege(
           'service_role', 'public.normalize_kr_mobile_e164(text)', 'EXECUTE'
       ) AS service_role,
       pg_catalog.has_function_privilege(
           'anon', 'public.normalize_kr_mobile_e164(text)', 'EXECUTE'
       ) AS anon,
       pg_catalog.has_function_privilege(
           'authenticated', 'public.normalize_kr_mobile_e164(text)', 'EXECUTE'
       ) AS authenticated;
```

`service_role`은 `true`, `anon`과 `authenticated`는 `false`여야 한다. 하나라도 다르면 배포를 중단한다.

배포 후 확인은 카카오 로그인의 전화번호 저장과 구글 로그인의 사용자 행 생성을 모두 포함한다. 카카오 경로만 확인하면 `/api/user/me` 경로의 회복을 놓친다. 사용자 행 확인은 집계로만 하고 전화번호 원문과 이메일은 조회하거나 로그에 남기지 않는다.

advisory lock의 전역 순서는 rolling wrapper의 `payment -> product -> user ID 오름차순`, checkout과 직접 INSERT trigger 경로의 `product -> user`이다. product key는 모든 경로에서 `earlybird:groble:product:<product_id>`를 같은 방식으로 hash한다. checkout RPC가 INSERT trigger에 진입할 때 같은 transaction의 product lock을 다시 얻는 것은 reentrant이며, service-role 직접 INSERT도 trigger가 snapshot 조회 전에 product lock을 얻으므로 wrapper의 product-wide 판정 사이에 verified 주문을 끼워 넣을 수 없다. canonical 12개 인자 호출은 기존 `payment -> user` 순서를 유지한다. wrapper는 duplicate payment의 기존 주문 owner도 초기 sorted user set에 포함하므로 canonical로 위임할 때 payment와 해당 user lock을 같은 transaction에서 재진입하며, 다른 상품 wrapper와도 user lock 순서가 뒤집히지 않는다.

2026-07-18 원격 실측 기준은 `users` 약 0행/49KB, `earlybird_orders` 1행/128KB, `earlybird_webhook_events` 10행/72KB이다. push 직전 SQL editor에서 다음을 다시 실행한다.

```sql
SELECT relname,
       n_live_tup::BIGINT AS estimated_rows,
       pg_catalog.pg_size_pretty(pg_catalog.pg_total_relation_size(relid)) AS total_size
FROM pg_catalog.pg_stat_user_tables
WHERE schemaname = 'public'
  AND relname IN ('users', 'earlybird_orders', 'earlybird_webhook_events')
ORDER BY relname;

SELECT pid, usename, application_name, state, xact_start
FROM pg_catalog.pg_stat_activity
WHERE xact_start < pg_catalog.clock_timestamp() - INTERVAL '30 seconds'
  AND pid <> pg_catalog.pg_backend_pid()
ORDER BY xact_start;

SELECT pid, usename, application_name, state, xact_start, query_start
FROM pg_catalog.pg_stat_activity
WHERE pid <> pg_catalog.pg_backend_pid()
  AND state <> 'idle'
  AND (
      query ILIKE '%create_earlybird_checkout%'
      OR query ILIKE '%INSERT INTO public.earlybird_orders%'
  )
ORDER BY query_start;
```

어느 테이블이든 10,000행 또는 10MB를 넘거나 30초 이상 진행 중인 transaction이 있으면 일반 push를 중단하고 쓰기 트래픽을 제한한 maintenance window에서 다시 검토한다. Phase 1 직전에는 checkout과 직접 order INSERT를 중단하고 두 번째 조회가 0행인지 확인한다. Phase 1의 `ALTER TABLE`/trigger DDL은 이미 `earlybird_orders` relation을 사용 중인 transaction을 drain하고, 새 bridge는 커밋 이후 호출을 product-first 순서로 전환한다. relation lock에 아직 도달하지 않은 pre-Phase-1 호출까지 배제하려면 조회와 migration 사이에도 쓰기 제한을 유지해야 한다. Phase 1 bridge에서 이미 실행 중인 호출이 Phase 2 이후에 재개될 수 있으므로, renamed legacy body는 모든 application role에서 revoke한 채 유지하고 wrapper와 함께 별도 post-drain migration에서만 제거한다. 작은 실측 규모와 0 active writer가 유지되면 `npx supabase migration list --linked`로 순서를 재확인하고 위 release gate의 명시적 운영 승인을 받은 뒤 ordinary apply 단계로 진행한다.

`lock_timeout` 또는 `statement_timeout`으로 특정 파일이 실패하면 그 파일의 transaction은 전체 롤백된다. 자동 반복하거나 migration history를 수동 완료 처리하지 않는다. `migration list --linked`로 완료된 이전 파일과 실패한 파일을 확인하고, 대기 transaction을 제거하거나 maintenance window를 잡은 뒤 미적용 파일부터 재시도한다. `DUPLICATE_NORMALIZED_PHONE_REQUIRES_REVIEW`는 검증된 전화번호가 여러 사용자에게 연결된 상태이므로 재시도 대상이 아니라 계정 소유권 확인 후 데이터를 해결해야 하는 중단 조건이다.

12개 인자 canonical과 9개 인자 wrapper는 모두 bounded 입력 검증을 먼저 수행하고, `NULL`을 포함해 `payment.completed`가 아닌 event type을 duplicate 조회 전에 `GROBLE_PAYMENT_EVIDENCE_INVALID`로 거부한다. wrapper는 그 뒤 payment lock, namespaced product lock, 같은 상품의 미해결 verified owner, 기존 payment ID 주문 owner, 이메일 후보 user lock을 하나의 안정적인 ID 순서로 획득한다. 그 뒤 이미 처리된 event ID 또는 payment ID를 읽기 전용으로 확인하고, 알려진 재전송이면 canonical finalizer의 `duplicate_event` 또는 `duplicate_payment` 경로로 위임한다. 새 이벤트라면 구매자 이메일과 관계없이 같은 상품의 미해결 `verified_kakao_phone` 주문을 product lock 아래에서 다시 확인한다. 하나라도 있으면 webhook event나 idempotency row를 쓰기 전에 `GROBLE_CANONICAL_PHONE_REQUIRED`로 롤백하며, 처리 가능한 `legacy_email` 후보가 없는 경우에도 같은 오류로 중단한다. 새 인스턴스의 12개 인자 canonical 호출이 같은 payment ID로 동시에 들어와도 payment lock에서 먼저 직렬화되므로 user/payment 역순 교착이 없어야 한다. 이전 인스턴스가 모두 drain된 후에도 wrapper와 Phase 1 internal checkout body를 즉시 삭제하지 않고, 호출 현황을 확인한 후 별도 post-drain forward migration으로만 제거한다.

## 결제 확정과 수량 운영

- 성공 화면 진입이나 프론트 숫자로 접수 확정하지 않는다.
- 공식 raw-body HMAC과 ±5분 timestamp를 통과한 `payment.completed`만 결제를 확정한다. `payment.cancel_requested`는 환불 검토 상태로만 전환하고, 동일 `merchantUid`의 `payment.refunded`가 최종 환불·접근 철회 신호다. 부분 환불(`partialRefund=true`)은 감사 기록만 남기며 전체 환불 상태로 전환하지 않는다.
- `verified_kakao_phone` 주문의 결제 완료는 checkout 시점의 불변 정규화 전화번호 snapshot으로만 매칭한다. 사용자 프로필 전화번호가 이후 바뀌어도 주문 snapshot은 바뀌지 않으며 이메일로 fallback하지 않는다. 이메일 매칭은 migration 전에 생성된 `legacy_email` 주문에만 허용한다.
- 같은 사용자·상품·금액에 해당하는 미결제 `legacy_email` 취소 주문이 여러 건이면 최신 주문을 임의로 고르지 않고 `ambiguous_buyer`로 격리한다.
- Groble 구매자의 정규화 전화번호와 소문자 이메일은 signed webhook transaction의 전화번호 우선·이메일 fallback 매칭 RPC 입력으로만 일시 처리한다. raw 전화번호·표시 이름은 RPC에 전달하지 않고, 이메일·전화번호·표시 이름을 주문·웹훅 이벤트에 영속 저장하지 않으며 브라우저 응답·Amplitude·Axiom에 전송하지 않는다. 카드 정보와 원본 payload도 저장하지 않는다.
- 다른 플랜의 최신 사전 점검으로 재시도해도 이전 `payment_pending` 주문을 취소·만료·교체하지 않으며 새 checkout을 만들지 않는다. 기존 주문의 불변 snapshot과 provider 귀속 가능성을 보존한다.
- Groble 완료 이벤트에는 앱의 주문 식별자가 없으므로, 같은 구매자가 같은 플랜을 새 snapshot으로 다시 열면 이전 주문과 구분할 수 없다. 같은 상품의 `payment_pending` 주문은 `EARLYBIRD_CHECKOUT_ACTIVE_PENDING_LINEAGE`, 같은 상품의 `payment_id IS NULL`인 `cancelled` 주문은 `EARLYBIRD_CHECKOUT_CANCELLED_UNRESOLVED_LINEAGE` 409으로 차단한다. 두 응답의 `subreason`은 저장된 불변 snapshot만으로 `STALE_PRICING_LINEAGE`(v1) 또는 `SUPERSEDED_LINEAGE`(그 외)로 정해진다. 전자는 상태 페이지에서 기존 결제창을 이어갈 수 있지만 후자는 상태만 확인하며 재시도·재개하지 않는다.
- 예외적으로 운영자가 Groble 판매 대시보드에서 해당 checkout 이후의 판매가 없음을 직접 확인했을 때만, 확인 시각이 주문 생성 이후이면서 24시간 이내인 경우에 한해 아래 명령으로 단일 미결제 lineage를 `payment_failed`로 종결할 수 있다. 이 명령은 주문·구매자·대상·결제 식별자를 출력하지 않으며, 대시보드 확인 전에는 실행하지 않는다.

  ```bash
  npm run earlybird:reconcile-no-sale -- \
    --order-id <order UUID> \
    --provider-checked-at <ISO-8601 timestamp> \
    --reason provider_dashboard_no_sale \
    --confirm-provider-dashboard-no-sale
  ```

  이 절차는 자동화, cron, webhook, recovery에서 호출하지 않는다. 주문에 결제 ID·실결제액·결제시각·확인된 seller reference·연결된 결과 중 하나라도 있으면 fail closed한다. 다른 시각이나 사유로의 재실행도 거부하며, 동일한 감사 기록에 대한 정확한 재실행만 멱등 처리한다.

  종결 뒤 도착한 서명된 결제는 새 주문에 자동 귀속하지 않는다. seller reference가 종결 주문을 정확히 가리키면 해당 주문을 `refund_pending`으로 보내고, reference가 없어서 종결 주문과 새 주문을 구분할 수 없거나 reference가 결제 증거와 충돌하면 webhook 감사 행을 `ambiguous_buyer`로 남겨 수동 검토한다. 새 주문의 정확한 seller reference가 확인된 결제만 새 주문의 정상 결제로 처리한다.
- Basic과 Standard는 각각 독립된 서버 한도 10건과 순번 1~10을 사용한다. 한 플랜의 남은 수량을 다른 플랜으로 옮기지 않는다.
- 채널 표시 수량과 가격의 정본은 [운영 원가 문서의 Groble 얼리버드 가격](./operations-cost-model.md#groble-얼리버드-가격)과 함께 확인한다.
- Groble 상품 재고와 서버 inventory를 동시에 유지한다.
- 이미 결제된 11번째 예외는 `overflow_refund_required`로 분리된다. 운영자는 이 상태를 환불 처리 대상으로 확인하고, 실제 조치는 승인된 Groble 운영 절차를 따른다.
- 구매자 취소 요청은 `refund_pending`으로 표시한다. 서명된 `payment.refunded` 전체 환불은 서비스 역할 전용 RPC로 해당 `merchantUid`의 기존 주문만 `refunded`로 종결한다.
- 취소 요청 webhook이 결제 완료 webhook보다 먼저 도착해도 후속 결제를 판매로 확정하거나 수량에 포함하지 않고 `refund_pending`으로 재조정한다.
- 취소된 주문의 결제가 뒤늦게 도착했을 때 실결제액이 `0원 이상`이고 checkout snapshot의 예상 금액 이하라면 쿠폰 할인 결제를 포함해 원래 주문에 `late_cancelled_payment`로 귀속하고 `refund_pending`으로 격리한다. 예상 금액 초과, 다른 상품, 복수 후보는 귀속하지 않으며 판매 수량에도 포함하지 않는다.
- 결제 확정은 `analysis_requests`를 만들거나 Cloud Tasks/V2 자동 분석을 시작하지 않는다.

### 개인정보 없는 유료 수요 보고서

```bash
npm run report:earlybird-demand -- --start 2026-07-24 --end 2026-08-01
```

기간은 UTC 기준 시작일 포함·종료일 제외이며 1~90일만 허용한다. 유료 수요에는 `paid`·`analysis_in_progress`·`completed` 상태이면서 실결제액, payment ID, 서버 발급 seller reference 확인 시각이 모두 존재하는 주문만 들어간다. 리다이렉트, 클라이언트 이벤트, 수동 연결, 테스트 전송, reference가 확인되지 않은 과거 주문은 확정 수요에 포함하지 않는다.

출력은 플랜별 결제 건수·매출·남은 수량과 환불 책임·기한 초과·미확인 결제·대기 checkout·Plus 대기 수의 집계만 포함한다. 사용자명, 구매자 연락처, 주문·결제·webhook ID, seller reference, 공급자 식별자는 조회 결과와 stdout에 포함하지 않는다. 미확인 유료 주문 또는 기한 초과 작업이 하나라도 있으면 JSON은 출력하되 종료 코드는 `1`이므로 운영자가 먼저 확인해야 한다. 확정 수요 건수는 Starter 전환 판단 자료일 뿐 구독 구매나 credential 교체를 승인하거나 자동 실행하지 않는다.

### 유료 주문 이행 gate

reference가 확인된 `paid` 주문은 webhook transaction에서 먼저 `earlybird_fulfillments.awaiting_operator` 행을 만든다. 이 결제 transaction 자체는 `analysis_requests`, provider run, Gemini attempt, Cloud Task를 만들지 않는다.

수동 이메일 전달 버전의 주문은 결제 확정 후 운영자의 명시적 승인을 기다린다. 운영자는 결제 기록에서 주문과 결제할 때 입력한 이메일을 대조한다. 결과가 공개되면 결제 확인 시점부터 1일 이내에 소유자 전용 결과 링크를 그 주소로 보낸다.

신규 자동 분석의 승인 경계는 Vercel webhook의 두 변수다.

- `EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED=false` 또는 미설정이면 결제는 정상 확정·알림되지만 concierge의 `awaiting_operator`에 남는다.
- 값을 정확히 `true`로 설정하려면 `EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE`에 고정 RFC3339 시각을 함께 설정해야 한다. signed `payment.completed.paidAt`이 그 시각 이상인 주문만 `secondary` token slot을 주문·preflight에 원자적으로 고정한 뒤 durable admission한다.
- cutoff 이전 결제와 그 duplicate webhook은 이후 재전송돼도 자동 승인하지 않는다. cutoff를 rollout 중 과거로 이동하지 않는다.

자동 분석 출시 시 canonical `analysis-worker`는 다음 값을 사용한다.

```dotenv
EARLYBIRD_AUTOMATIC_FULFILLMENT_ENABLED=false
ANALYSIS_V2_RECOVERY_ENABLED=true
```

첫 번째 설정은 별도 recovery sweep가 cutoff와 무관하게 과거의 유효한 `awaiting_operator` 행까지 자동 승인하지 않게 한다. 두 번째 설정은 이미 webhook에서 승인된 `admission_pending`·`retryable_failure` 작업만 계속 drain한다. webhook gate를 false로 되돌리면 신규 자동 승인은 즉시 멈추고 기존 concierge 경로와 이미 승인된 작업의 recovery는 유지된다.

preflight는 새 run에 한해 `primary`, `quinary`, `senary`를 결정적으로 분배한다. 이미 provider run이 있는 preflight는 `tenth`를 포함한 저장된 슬롯을 그대로 재개한다. 결제 후 정식 `apify_v1` 분석은 주문별 `secondary`만 사용하며 다른 슬롯으로 회전하거나 폴백하지 않는다.

기본값이 `false`이거나 플래그가 없을 때는 아래 운영자 명령 경계가 그대로 유지된다.
아래 명령의 exact flag가 결제 API 호출 가능성을 인지한 운영자의 명시적 승인 경계다.

```bash
npm run earlybird:fulfill -- \
  --order-id <reference-confirmed paid order UUID> \
  --confirm-paid-api-call
```

명령은 주문 UUID만 받는다. Instagram username, 구매자 연락처, 플랜, 금액, provider
token, credential slot은 인자로 받지 않으며 stdout에도 출력하지 않는다. 서버는 주문의
불변 user/preflight/plan snapshot을 다시 검증하고, 만료되어 보존된 commercial
preflight를 그 snapshot으로 한 시간만 재활성화한 뒤 로그인 없는 최신 profile
사전점검을 수행한다. 최신 수량에서 구매 플랜을 사용할 수 있을 때만 전역 lease로
production V2 요청 하나와 `coordinator:bootstrap`을 원자적으로 만들고 dispatch한다.

첫 실행 결과가 `admission_pending`이면 오류가 아니라 최신 사전점검 대기 상태다.
maintenance recovery는 운영자가 승인했거나 위 canonical gate로 검증·승인된 행을 재실행한다. 요청 생성 뒤에는 V2 job
recovery가 같은 request/job identity를 재사용하며, 완료 요청만 주문과 outbox를
`completed`로 맞춘다. 결제·snapshot·소유권 불일치, 새 수량에서의 플랜 불가, 분석
실패는 새 유료 요청을 임의 생성하지 않고 `manual_review`로 보낸다.

CLI 출력은 `orderId`, bounded `status`, 생성된 경우의 `requestId`, `nextAction` 네
필드뿐이다. `manual_review`는 결제 취소나 환불을 자동 실행한다는 뜻이 아니며, 기존
환불 운영 절차에서 별도로 확인해야 한다.

### 결제 후 대상 비공개·없는 계정 (2026-12-13)

결제 직후 fresh admission 재조회가 `ANALYSIS_V2_TARGET_PRIVATE` 또는
`ANALYSIS_V2_TARGET_NOT_FOUND`로 막히면 `mark_earlybird_fulfillment_manual_review`가
같은 transaction에서 이행을 `manual_review`(`TARGET_PRIVATE`/`TARGET_NOT_FOUND`)로,
유효한 유료(`0원 초과`) `paid` 주문을 `refund_pending`으로 바꾼다
(`20261213090000_target_private_refund_pending.sql`). 구매자 상태 화면은 분석 불가와
전액 환불을 안내하고, 유료 분석 알림 채널에 "환불이 필요해요" 알림이 간다.

Groble은 판매자 환불 API를 제공하지 않으므로 운영자가 Groble 판매 관리에서 전액
환불한다. 구매자 화면에 이미 전액 환불 안내가 나갔으므로 인스타그램에서 공개로 보여도
환불한다. `refund_pending`을 `paid`로 되돌리는 경로는 없고(보류·provider 복구 RPC 모두
`paid`를 요구), 다시 분석을 원하는 구매자는 새로 결제한다. 서명된 `payment.refunded`가 주문을
`refunded`로 닫는다. 3회 조회 실패(`ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE`)와 0원 쿠폰
주문은 기존 `TARGET_UNAVAILABLE` 수동 검토와 provider 장애 복구 절차를 그대로 따른다.

### 결제 후 대상 상호작용 수집 오류 재개 (2026-12-13)

주문 3489e7b7에서 댓글 수집기가 댓글 0개 게시물에 `no_items` + `HTTP 200 undefined` 행을
돌려줘 `track:target-evidence:collect`가 `SCRAPING_ERROR`로 멈췄다. 같은 빌드(0.0.699)는
12-12까지 이 경우 `HTTP 404 Not found`를 돌려줬다. 이제 두 응답 모두 댓글 없는 게시물로 본다.

이 단계의 `SCRAPING_ERROR`로 멈춘 유료 주문은 수정이 배포된 뒤
`resume_failed_paid_analysis_v1`로 한 번 재개할 수 있다. 함수는 그 작업의 Apify 실행이 모두
`succeeded`일 때만(저장된 데이터셋 해석이 실패한 경우) 재개하고, 실행 자체가 실패·중단된 주문은
`blocked`를 돌려준다. 재개 전에 멈춘 작업의 Cloud Tasks task가 모두 NOT_FOUND인지 확인한다. 재개하면 대상 수집은 이미 성공한 Apify 실행을 다시 읽어
새 과금이 없다. 실패 정리로 중단된 후보 프로필 배치는 재개 기록이 있을 때만 새 실행으로 다시
수집한다(배치당 최대 2회, 약 $0.06). 다른 작업의 `SCRAPING_ERROR`는 이 함수로 재개하지 않는다.

### 공개 프로필 수집 부족과 재개 (2026-12-19)

주문 6e61e33f는 공개 맞팔 223명 중 221명의 프로필을 읽었지만, 읽지 못한 2명이 마지막 13명
배치에 몰려 `ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE`로 멈췄다. 허용치 10%를 배치마다 셌기
때문이다. 이제 주문의 공개 프로필 전체를 기준으로 10%까지 허용한다
(`analysis_v2_profile_order_failures_within_limit`). 허용되는 실패는 전과 같이 `incomplete`와
`schema`뿐이고, 해당 계정은 판독 불가로 남는다. 판독 대상의 프로필은 이 기준을 쓰지 않는다.

이 오류로 멈춘 유료 주문은 저장된 결과가 주문 전체 기준을 통과할 때만
`resume_failed_paid_analysis_v1`로 한 번 재개할 수 있다. 새 기준을 읽는 유료 워커가 배포된 뒤에
재개하고, 그 전에 멈춘 작업의 Cloud Tasks task가 모두 NOT_FOUND인지 확인한다. 멈춘 프로필
배치는 저장된 결과를 다시 읽으므로 새 Apify 실행이 없다. 주문이 멈춘 뒤에 응답이 도착해 결과가
저장되지 않은 AI 호출은, 그것이 첫 시도였으면 한 번만 다시 호출한다(그만큼 AI 비용이 다시 든다).
호출 한도(429) 뒤에 받은 응답이면 다시 호출하지 않고 해당 계정을 미확정으로 남긴다.

### fresh-admission provider 장애 복구

결제와 seller reference는 유효하지만 요청 생성 전에 fresh profile admission이 정확히
3회 실패해 `TARGET_UNAVAILABLE` 수동 검토로 격리된 건은, provider routing을 실제
serving revision에서 수정한 뒤에만 아래 전용 명령으로 재무장한다.

```bash
npm run earlybird:recover-fresh-admission -- \
  --order-id <reference-confirmed paid order UUID> \
  --confirm-fresh-admission-provider-recovery
```

전용 RPC는 `paid`, payment ID·금액·상품 일치, seller reference 확인, 결과 요청 없음,
만료된 production preflight, `ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE` 3회 실패를 한
transaction 안에서 다시 확인한다. 정확히 일치할 때만 기존 preflight를 보존한 채 새
30분 admission 세대를 만들며 결제·환불 상태는 수정하지 않는다. 재실행 시 이미 생성된
요청을 재사용하고, CLI stdout은 식별자를 제거한 `status`와 `nextAction`만 출력한다.

### 만료 preflight 보존

`earlybird_orders.preflight_id`와 `earlybird_waitlist.preflight_id`는 의도적으로 `ON DELETE RESTRICT`를 사용한다. 만료된 연결 preflight는 retention 작업에서 대상 프로필 PII를 `retained.*` tombstone으로 scrub하지만, 주문 또는 대기 신청이 참조하는 동안 행 자체는 삭제하지 않는다. 어느 상업 레코드에서도 참조하지 않고 provider 사용액도 모두 정산된 만료 tombstone만 삭제할 수 있다. FK를 `CASCADE`로 바꾸거나 retention 500을 재시도로만 덮지 않는다.

## 수동 결과 연결

판독 작업을 수동으로 진행할 때 주문 상태는 `paid`에서 `analysis_in_progress`, `completed` 순으로 변경한다. 완료 주문에 `result_request_id`를 연결할 수 있지만, 연결된 `analysis_requests.user_id`가 주문 소유자와 같고 결과가 완료 상태일 때만 링크가 표시된다.

이 변경에는 운영자 UI가 포함되지 않는다. 서비스 역할을 사용하는 운영 도구는 주문 소유권을 검증하고 최소 필드만 갱신해야 하며, 토큰·서명·구매자 정보를 로그에 남기지 않는다.

## 정책 문구

애플리케이션에 새로운 취소·환불 안내를 추가하지 않는다. Groble 상품 화면에는 심사를 통과한 실제 정책 원문만 유지하고, 변경이 필요하면 승인된 원문을 별도 제공받아 검토 후 반영한다.

예외(2026-12-13 사용자 요청): 결제 후 대상이 비공개로 바뀌었거나 없는 계정이라 분석할 수 없는 주문에 한해, 구매자 상태 화면에 "입력해주신 계정이 비공개 계정으로 전환돼서 분석이 불가능합니다"(없는 계정은 "입력해주신 계정을 찾을 수 없어 분석이 불가능합니다")와 "결제 금액은 전액 환불해 드려요"/"결제 금액은 전액 환불됐어요" 안내를 표시한다.
