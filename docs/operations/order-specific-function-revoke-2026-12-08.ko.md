# 주문 전용 함수 권한 회수 (P2 정리 1단계) — 2026-12-08

12-04~12-08 일회성 복구 migration이 만든 주문 전용 함수 중, 지금 아무것도 부르지 않는 함수의 EXECUTE 권한만 회수한다. 삭제(DROP)·재정의는 하지 않는다. 2주 지켜본 뒤 2단계에서 지운다.

- migration: `supabase/migrations/20261208170000_revoke_finished_order_specific_functions.sql`
- 기준: 운영 DB 2026-12-08 조회(마지막 적용 migration `20261208165000`), 코드 `origin/main` `93a3aabf`

## 숫자

| 구분 | 개수 |
| --- | ---: |
| 후보 (12-04~12-08 생성 주문 전용 함수) | 461 |
| └ 이름에 주문 결제 시각 토큰이 있는 함수 (`_2047_`, `_235008_` 등) | 396 |
| └ 토큰은 없지만 같은 복구 migration이 한두 주문용으로 만든 헬퍼 | 65 |
| 권한 회수 (이번 migration) | 60 |
| └ 이미 소유자(postgres)만 EXECUTE → 권한 변화 없음, COMMENT만 추가 | 54 |
| └ service_role EXECUTE 회수 | 6 |
| 라이브 호출자 때문에 유지 | 401 |
| └ 후보가 아닌 함수·CHECK 제약·앱 코드가 직접 호출 | 290 |
| └ 유지 대상 주문 전용 함수를 거쳐 닿음 (전이) | 111 |
| 기타 사유로 유지 (후보 중) | 0 |
| 후보에서 제외 (토큰은 있지만 주문 전용이 아님) | 1 |

앞선 추정(약 279개)보다 많다. 토큰 없는 헬퍼 65개와 이름 정규식(`_[0-9a-f]{6}`)에 안 걸리는 4자리 토큰(`_2047_`, `_0251_` 등) 함수가 더해졌다.

후보에서 제외한 1개: `paid_coupon_reused_gender_resolution_before_0109` — 이름에 `0109`가 있지만 범용 함수 `paid_coupon_reused_gender_resolution`의 이전 본문을 복사한 것이고 그 범용 함수가 지금도 호출한다.

## 판정 방법

1. **다른 DB 함수**: 운영 DB 함수 1,613개(public·paid_standard_capacity·private·auth·storage·realtime) 본문(`pg_proc.prosrc`)에서 이름을 찾았다. 주석을 빼도, 대소문자를 무시해도, `이름(` 형태만 세도 결과가 같았다. 후보가 아닌 함수가 부르면 라이브 호출자로 봤다. 범용 함수가 이름을 동적으로 조립하는 곳(`EXECUTE format`)은 없었다.
2. **트리거·뷰·정책·기본값·제약**: `pg_depend`로 확인했다. 후보 10개가 CHECK 제약 두 개에서 쓰인다(아래 표). 트리거·뷰·정책·기본값에서 쓰는 후보는 없다. `pg_cron`은 설치되어 있지 않고, 함수 이름을 저장하는 `regproc`/`regprocedure` 컬럼도 없다.
3. **앱 코드**: `main`의 추적 파일 전체(migration 제외: `lib/`, `app/`, `scripts/`, `services/`, `tests/` 등)에서 식별자를 찾았다. 테스트에서만 쓰는 함수는 라이브로 보지 않았다.
4. **전이**: 유지하는 함수가 부르는 후보도 유지했다.
5. **권한**: `proacl`을 확인했다. 후보 461개는 모두 소유자 postgres이고, PUBLIC·anon·authenticated 권한은 하나도 없다. service_role EXECUTE는 44개(회수 6 + 유지 38), 나머지 417개는 postgres 전용이다.
6. **주문 상태**: 후보 본문에 고정된 결제 시각으로 주문을 찾으면 모두 완료다(1건은 환불). 예외는 12-03 00:41:23 Basic 한 건(`analysis_in_progress` / fulfillment `manual_review`)이고, 이 주문을 가리키는 함수(`earlybird_follower_recovery_scope_attempts`, `earlybird_paid_basic_standalone_admitted_followers`)는 유지 목록에 있다.

## migration 안전장치

- **드리프트 가드 (REVOKE 전)**: 60개가 각각 public에 정확히 하나이고 인자(`pg_get_function_identity_arguments`)가 같아야 한다. 목록 밖 함수 본문(비시스템 스키마 전체, 소문자로 비교)에 이름이 하나라도 나오거나 `pg_depend`에 의존 객체가 있으면 전체가 실패한다.
- **사후 검증**: 표시 COMMENT가 붙은 함수가 정확히 60개이고, 모두 소유자 말고는 EXECUTE가 없어야 한다.
- 2026-12-08 운영 DB에서 같은 식을 SELECT로 실행했다: 목록 60, 시그니처 드리프트 0, 목록 밖 호출자 0, 의존 객체 0, 소유자 외 권한 6(= 회수 대상 6개). 양성 대조로 유지 함수 이름을 넣으면 호출자와 CHECK 제약을 잡는다.
- 소유자 postgres는 EXECUTE를 계속 가진다. postgres 소유 SECURITY DEFINER 경로는 영향이 없다.
- PGlite에 같은 시그니처의 스텁 60개를 만들어 리허설했다: 정상 적용 시 표시 60개, service_role·anon EXECUTE 0. 목록 밖 호출자 추가, 인자 변경, 오버로드 추가, 함수 누락, CHECK 제약 의존, 다른 역할 권한 남음은 각각 해당 오류로 전체가 실패했다.

## 권한 회수 60개

| 함수 | 기존 EXECUTE |
| --- | --- |
| `bind_paid_basic_1601_feature_replay(uuid,jsonb)` | postgres, **service_role** |
| `bind_paid_basic_2047_feature_replays(uuid,jsonb)` | postgres, **service_role** |
| `earlybird_plus_1037_first_name_groups(uuid)` | postgres |
| `earlybird_standard_profile_0101_media_verified(uuid,jsonb)` | postgres |
| `earlybird_standard_profile_0101_old_tasks(uuid)` | postgres |
| `earlybird_standard_profile_0101_source(uuid,uuid)` | postgres |
| `earlybird_standard_profile_0109_media_verified(uuid,jsonb)` | postgres |
| `earlybird_standard_profile_0109_resolver_keys(uuid,uuid,jsonb)` | postgres |
| `earlybird_standard_profile_0109_source(uuid,uuid)` | postgres |
| `earlybird_standard_profile_0109_task_fingerprint(uuid)` | postgres |
| `earlybird_standard_profile_0109_validate_resolver_results(uuid,uuid,jsonb)` | postgres |
| `earlybird_standard_profile_2345_media_verified(uuid,jsonb)` | postgres |
| `earlybird_standard_profile_2345_resolver_keys(uuid,uuid,jsonb)` | postgres |
| `earlybird_standard_profile_2345_source(uuid,uuid)` | postgres |
| `earlybird_standard_profile_2345_task_fingerprint(uuid)` | postgres |
| `earlybird_standard_profile_2345_validate_resolver_results(uuid,uuid,jsonb)` | postgres |
| `enqueue_earlybird_basic_private_name_recovery(uuid,uuid)` | postgres |
| `enqueue_earlybird_basic_profile_shortfall(uuid,uuid)` | postgres |
| `enqueue_earlybird_standard_0956_rearm(uuid,text)` | postgres |
| `enqueue_earlybird_standard_235008_rearm(uuid,text)` | postgres |
| `enqueue_earlybird_standard_235047_rearm(uuid,text)` | postgres |
| `enqueue_earlybird_standard_profile_0101_replay(uuid,text,jsonb)` | postgres |
| `enqueue_earlybird_standard_profile_0109_replay(uuid,text,jsonb,jsonb,jsonb)` | postgres |
| `enqueue_earlybird_standard_profile_2345_replay(uuid,text,jsonb,jsonb)` | postgres |
| `enqueue_paid_basic_1939_archive_successor_v1(uuid,uuid,text,text,text,jsonb,text[])` | postgres |
| `enqueue_paid_basic_204532_archive_successor_v1(uuid,uuid,text,text,text,text)` | postgres |
| `enqueue_paid_basic_204532_media_successor_v1(uuid,uuid,text,text,text,text,jsonb)` | postgres |
| `enqueue_paid_basic_233538_archive_successor_v1(uuid,uuid,text,text,text,jsonb,jsonb)` | postgres |
| `enqueue_paid_basic_narrative_alias(uuid,text,text)` | postgres |
| `enqueue_paid_plus_010417_archive_successor_v1(uuid,uuid,jsonb,text)` | postgres |
| `link_paid_basic_1952_saved_feature_media(uuid,jsonb)` | postgres |
| `paid_basic_1939_archive_manifest_matches_v1(jsonb,jsonb)` | postgres |
| `paid_basic_1952_saved_feature_media_sources(uuid)` | postgres |
| `paid_basic_233538_archive_manifest_matches_v1(jsonb,jsonb)` | postgres |
| `paid_basic_233538_partner_manifest_matches_v1(jsonb,jsonb)` | postgres |
| `paid_basic_233538_partner_operations_v1(uuid,uuid)` | postgres |
| `paid_standard_2040_g3_provider_inventory_sha(uuid)` | postgres |
| `rearm_unsent_paid_basic_2047_feature_replays(uuid)` | postgres, **service_role** |
| `resume_paid_basic_1843_following_shortfall_v1(uuid,text)` | postgres |
| `resume_paid_basic_1939_partner_archive_v1(uuid,text)` | postgres |
| `resume_paid_basic_1939_private_archive_v1(uuid,jsonb,text)` | postgres |
| `resume_paid_basic_1939_reverse_archive_v1(uuid,jsonb,text)` | postgres |
| `resume_paid_basic_204532_retained_profiles_v1(uuid,text)` | postgres |
| `resume_paid_basic_2047_first_feature(uuid,jsonb,text)` | postgres |
| `resume_paid_basic_2047_first_triage(uuid,jsonb,text)` | postgres |
| `resume_paid_basic_2047_followup_features(uuid,jsonb,text)` | postgres |
| `resume_paid_basic_2047_narrative_media(uuid,text,jsonb)` | postgres |
| `resume_paid_basic_2047_one_feature(uuid,text,text)` | postgres |
| `resume_paid_basic_2047_saved_six(uuid,text,text)` | postgres |
| `resume_paid_basic_233538_saved_reverse_likes_v1(uuid,text,text,text,text,text)` | postgres |
| `resume_paid_gender_partner_input(uuid,integer,text)` | postgres, **service_role** |
| `resume_paid_standard_2040_relationships_v1(uuid,text,text,text)` | postgres |
| `resume_paid_standard_2040_saved_coverage_v1(uuid,text,text,text,text)` | postgres |
| `resume_paid_standard_2040_single_post_from_details_v1(uuid,text,text,text,text,text,text)` | postgres |
| `resume_paid_standard_2040_single_post_v1(uuid,text,text,text,text,text,text,text,text,text)` | postgres |
| `resume_paid_standard_2040_target_v1(uuid,text,text,text,text,text)` | postgres |
| `start_paid_basic_010351_signed_recovery(uuid,text)` | postgres |
| `start_paid_basic_1601_feature_replay(uuid)` | postgres, **service_role** |
| `start_paid_basic_1952_profile_only(uuid,text,text,text)` | postgres |
| `start_paid_basic_2047_feature_replays(uuid)` | postgres, **service_role** |

테스트 참조: 회수 대상 중 6개를 pglite 테스트가 쓴다 (`tests/analysis/execution/paid-retained-profile-source-pglite.test.ts`, `tests/operations/routes/admin/analysis-audit/paid-feature-recovery-pglite.test.ts`). 이 테스트들은 자기 migration 파일만 읽어 함수를 만들기 때문에 이번 migration의 영향을 받지 않는다. 기본 CI는 타입체크만 한다.

## 라이브 호출자 때문에 유지 (401)

직접 호출자별 개수 (한 함수가 여러 호출자를 가질 수 있음):

| 직접 호출자 | 후보 수 |
| --- | ---: |
| `reserve_analysis_v2_provider_run` | 83 |
| `load_analysis_v2_collection_context_with_policy_v2` | 76 |
| `freeze_analysis_v2_relationships` | 52 |
| `checkpoint_analysis_v2_relationship_side` | 38 |
| `claim_analysis_v2_scheduler_operation` | 26 |
| `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1` | 25 |
| `reserve_vertex_ai_budget` | 24 |
| `reserve_analysis_v2_ai_attempt` | 22 |
| `checkpoint_analysis_v2_private_names` | 19 |
| `load_earlybird_vertex_incident_profile_media` | 13 |
| `analysis_v2_complete_result_and_purge_internal` | 12 |
| `resolve_earlybird_vertex_incident_provider` | 12 |
| `load_analysis_v2_profile_ai_stage_batches` | 11 |
| `apply_analysis_v2_paid_gender_review` | 11 |
| `resume_queued_earlybird_standard_profile_rearm` | 10 |
| `analysis_v2_relationship_side_json` | 10 |
| `load_analysis_v2_ai_runtime_policy_v1` | 10 |
| `assert_earlybird_vertex_incident_model_not_repeated` | 9 |
| 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts` | 9 |
| `analysis_v2_result_summary_json` | 8 |
| `resume_saved_paid_gender_review` | 8 |
| `authorize_analysis_v2_vertex_dispatch_v1` | 8 |
| `earlybird_checkpoint_recovery_proven` | 7 |
| `checkpoint_analysis_v2_profile_fallback` | 7 |
| `analysis_v2_result_partner_safety_row_matches` | 6 |
| `load_admin_orders_sorted` | 6 |
| CHECK `analysis_v2_relationship_sides_count_check` | 5 |
| `paid_coupon_profile_replay_load_adoption` | 5 |
| `resolve_analysis_v2_recovery_provider_run` | 5 |
| `earlybird_relationship_evidence_recovery_ready` | 5 |
| `analysis_v2_profile_repair_username_set` | 5 |
| 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts` | 5 |
| CHECK `analysis_v2_result_summary_coverage_check` | 5 |
| 앱 `lib/services/analysis/v2-paid-basic-1601-feature-recovery.ts` | 4 |
| 앱 `lib/services/analysis/v2-collection-executors.ts` | 3 |
| `paid_coupon_reused_gender_resolution` | 3 |
| `analysis_v2_feature_reuse_matches` | 3 |
| `checkpoint_analysis_v2_dag_manifest` | 2 |
| `load_analysis_v2_ai_preparation` | 2 |
| `analysis_v2_paid_gender_review_for_batch` | 2 |
| `enqueue_earlybird_standard_profile_rearm` | 2 |
| `pin_original_paid_relationship_coverage_policy` | 2 |
| `register_paid_analysis_capacity_v1` | 2 |
| 앱 `lib/services/analysis/v2-paid-basic-2047-feature-materialization.ts` | 2 |
| `earlybird_provider_run_adoption_ready` | 2 |
| `checkpoint_analysis_v2_profile_repair` | 2 |
| 앱 `lib/services/analysis/v2-ai-scoring-runtime-deps.ts` | 2 |
| `earlybird_standard_narrative_replay_proven` | 2 |
| 앱 `lib/services/analysis/v2-ai-scoring-stage-store.ts` | 2 |
| `lock_analysis_v2_profile_plan_job` | 1 |
| `analysis_v2_ai_fallback_evidence_matches` | 1 |
| `enqueue_earlybird_relationship_evidence_recovery` | 1 |
| `resume_queued_paid_narrative` | 1 |
| 앱 `lib/services/analysis/v2-paid-coupon-media-recovery.ts` | 1 |
| `finish_earlybird_vertex_incident_preflight` | 1 |
| `analysis_v2_populate_result_gender_stats` | 1 |
| `complete_analysis_v2_preflight_admission` | 1 |

눈여겨볼 점:

- 가드 훅(`..._allows_profile_charge`, `..._scope`, `..._expected_profile_membership` 등)은 범용 함수 `reserve_analysis_v2_provider_run`, `load_analysis_v2_collection_context_with_policy_v2`, `freeze_analysis_v2_relationships`, `checkpoint_analysis_v2_relationship_side`, `claim_analysis_v2_scheduler_operation` 등이 직접 부른다. 범용 함수를 고치기 전에는 권한도 뺄 수 없다.
- CHECK 제약 `analysis_v2_relationship_sides_count_check`, `analysis_v2_result_summary_coverage_check`가 후보 10개(`analysis_v2_basic_0251_*`, `analysis_v2_basic_1843_*`, `analysis_v2_basic_1850_*`, `analysis_v2_plus_1037_*`, `analysis_v2_standard_1053_*`)를 부른다. 이 10개는 SECURITY INVOKER에 service_role EXECUTE가 있어서, 권한을 빼면 해당 테이블 쓰기가 실패한다.
- 앱 코드: `lib/services/analysis/v2-paid-basic-010351-recovery.ts`, `v2-paid-basic-1601-feature-recovery.ts`, `v2-paid-basic-2047-feature-recovery.ts`, `v2-paid-basic-2047-feature-materialization.ts`, `v2-collection-executors.ts`, `v2-ai-scoring-stage-store.ts`, `v2-ai-scoring-runtime-deps.ts`, `v2-paid-coupon-media-recovery.ts`가 주문 전용 RPC를 부른다.
- 범용 이름이지만 주문 목록을 품은 함수가 호출자인 경우가 있다: `resume_saved_paid_gender_review`(주문 시각 여러 개 고정), `resume_queued_earlybird_standard_profile_rearm`, `enqueue_earlybird_standard_profile_rearm`, `earlybird_relationship_evidence_recovery_ready`, `earlybird_standard_narrative_replay_proven`, `pin_original_paid_relationship_coverage_policy`, `load_admin_orders_sorted`. 12-03 이전에 만들어졌거나 범용 이름이라 이번 후보에 넣지 않았고, 그래서 이들이 부르는 후보는 유지했다.

<details><summary>유지 401개 전체 목록 (← 호출자, "(경유)"는 유지되는 주문 전용 함수를 거쳐 닿음)</summary>

- `analysis_v2_basic_0251_coverage_exception` ← CHECK `analysis_v2_relationship_sides_count_check`, `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `checkpoint_analysis_v2_relationship_side`
- `analysis_v2_basic_0251_shortfall_request` ← CHECK `analysis_v2_result_summary_coverage_check`, `analysis_v2_result_summary_json`
- `analysis_v2_basic_1843_shortfall_counts` ← CHECK `analysis_v2_result_summary_coverage_check`, `analysis_v2_result_summary_json`, `load_admin_orders_sorted`
- `analysis_v2_basic_1843_shortfall_side` ← CHECK `analysis_v2_relationship_sides_count_check`, `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `checkpoint_analysis_v2_relationship_side`
- `analysis_v2_basic_1850_coverage_exception` ← CHECK `analysis_v2_relationship_sides_count_check`, `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `checkpoint_analysis_v2_relationship_side`
- `analysis_v2_basic_1850_shortfall_request` ← CHECK `analysis_v2_result_summary_coverage_check`, `analysis_v2_result_summary_json`
- `analysis_v2_plus_1037_union_counts` ← CHECK `analysis_v2_result_summary_coverage_check`, `analysis_v2_result_summary_json`, `load_admin_orders_sorted`
- `analysis_v2_plus_1037_union_side` ← CHECK `analysis_v2_relationship_sides_count_check`, `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `analysis_v2_standard_1053_union_counts` ← CHECK `analysis_v2_result_summary_coverage_check`, `analysis_v2_result_summary_json`, `load_admin_orders_sorted`
- `analysis_v2_standard_1053_union_side` ← CHECK `analysis_v2_relationship_sides_count_check`, `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `apply_paid_basic_1939_successor_review_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `apply_paid_basic_204532_successor_review_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `apply_paid_basic_233538_successor_review_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `assert_paid_basic_010351_reservation` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `assert_paid_basic_1601_feature_replay_reservation` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `assert_paid_basic_2047_feature_replay_reservation` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `assert_paid_basic_2047_first_triage_reservation` ← (경유) `assert_paid_basic_2047_feature_replay_reservation`
- `assert_paid_basic_2047_followup_feature_reservation` ← (경유) `assert_paid_basic_2047_feature_replay_reservation`
- `assert_paid_basic_profile_1145_model_not_repeated` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `assert_paid_basic_profile_2047_model_not_repeated` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `bind_paid_basic_010351_operation` ← 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts`
- `can_retry_paid_basic_reverse_likes` ← 앱 `lib/services/analysis/v2-ai-scoring-runtime-deps.ts`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_001015_allows_private_batch_one` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_basic_001015_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_basic_001015_expected_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_001015_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_001015_scope` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_001015_source_key` ← (경유) `earlybird_basic_private_name_recovery_source_key`
- `earlybird_basic_001626_allows_private_batch_zero` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_basic_001626_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_basic_001626_expected_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_001626_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_001626_scope` ← `analysis_v2_profile_repair_username_set`, `checkpoint_analysis_v2_private_names`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_001626_source_key` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_001626_virgin_private_digest` ← `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_003013_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_basic_003013_expected_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_003013_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_003013_scope` ← `analysis_v2_profile_repair_username_set`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_003013_source_key` ← (경유) `earlybird_basic_private_name_recovery_source_key`
- `earlybird_basic_010351_private_hashes` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_010351_private_payload` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`
- `earlybird_basic_010351_scope` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_ai_runtime_policy_v1`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_ai_attempt`
- `earlybird_basic_010351_source_key` ← (경유) `earlybird_basic_private_name_recovery_source_key`
- `earlybird_basic_0251_approved_shortfall` ← `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_0251_followers_gen3` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_0251_gen4` ← `analysis_v2_complete_result_and_purge_internal`, `checkpoint_analysis_v2_relationship_side`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_0251_relationship_order` ← (경유) `earlybird_basic_0251_followers_gen3`, `earlybird_basic_0251_gen4`, `earlybird_basic_0251_relationship_source_proven`, `earlybird_basic_0251_relationship_state` 외 3
- `earlybird_basic_0251_relationship_source_proven` ← (경유) `earlybird_basic_0251_relationship_state`
- `earlybird_basic_0251_relationship_state` ← `checkpoint_analysis_v2_relationship_side`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_0251_retained_coregent_runs` ← `checkpoint_analysis_v2_relationship_side`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_0251_settled_relationship_pair` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_0501_coregent_archive_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_basic_0501_coregent_archive_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_0501_coregent_archive_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_0501_coregent_archive_scope` ← (경유) `earlybird_basic_0501_coregent_archive_bindings`, `earlybird_basic_0501_coregent_archive_ready`, `earlybird_basic_0501_coregent_archive_required`
- `earlybird_basic_0512_following_proven` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_0512_relationship_order` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_0512_relationship_source_proven` ← (경유) `earlybird_basic_0512_relationship_state`
- `earlybird_basic_0512_relationship_state` ← (경유) `earlybird_basic_coregent_dual_state`
- `earlybird_basic_1332_coregent_archive_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_basic_1332_coregent_archive_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_1332_coregent_archive_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_1332_coregent_archive_scope` ← (경유) `earlybird_basic_1332_coregent_archive_bindings`, `earlybird_basic_1332_coregent_archive_ready`, `earlybird_basic_1332_coregent_archive_required`
- `earlybird_basic_170053_archives_binding` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_basic_170053_archives_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_170053_archives_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_1700_following_repair` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1700_following_repair_enrolled` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1700_public_signal_enrolled` ← (경유) `earlybird_basic_1700_public_signal_ready`
- `earlybird_basic_1700_public_signal_ready` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1700_public_signal_required` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1746_coregent_receipts` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_1746_following_checkpoint` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1746_official_followers` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1746_official_followers_proven` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1843_shortfall_approved` ← `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `analysis_v2_result_summary_json`, `checkpoint_analysis_v2_relationship_side`, `load_admin_orders_sorted`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1850_approved_shortfall` ← `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1850_following_checkpoint` ← (경유) `earlybird_basic_1850_shortfall_ready`
- `earlybird_basic_1850_official_followers` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1850_recovery_dispatch` ← `analysis_v2_complete_result_and_purge_internal`, `freeze_analysis_v2_relationships`
- `earlybird_basic_1850_shortfall_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1920_following_order` ← `apply_analysis_v2_paid_gender_review`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resume_saved_paid_gender_review`
- `earlybird_basic_1920_following_retained` ← (경유) `earlybird_basic_1920_following_state`
- `earlybird_basic_1920_following_state` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_1952_coregent_source_proven` ← (경유) `earlybird_basic_1952_coregent_state`, `earlybird_basic_coregent_dual_source_proven`
- `earlybird_basic_1952_coregent_state` ← `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_2306_coregent_source_proven` ← (경유) `earlybird_basic_2306_coregent_state`, `earlybird_basic_coregent_dual_source_proven`
- `earlybird_basic_2306_coregent_state` ← `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_coregent_dual_bindings` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_coregent_dual_order` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_coregent_dual_source_proven` ← `earlybird_checkpoint_recovery_proven`
- `earlybird_basic_coregent_dual_state` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_final_profile_allows_charge` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_final_profile_missing` ← (경유) `earlybird_basic_final_profile_allows_charge`, `earlybird_basic_old_profile_build_rejected`
- `earlybird_basic_first_collections_ready` ← `resolve_analysis_v2_recovery_provider_run`
- `earlybird_basic_nologin_repair_actor` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_nologin_repair_following_proven` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_nologin_repair_generation` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_nologin_repair_history` ← (경유) `earlybird_basic_nologin_repair_ready`, `earlybird_basic_retained_tolerance_authorized`
- `earlybird_basic_nologin_repair_old_task` ← (경유) `earlybird_basic_nologin_repair_ready`
- `earlybird_basic_nologin_repair_ready` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_nologin_repair_scope` ← `pin_original_paid_relationship_coverage_policy`
- `earlybird_basic_old_profile_build_rejected` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_parallel_old_task` ← (경유) `earlybird_basic_parallel_relationship_ready`
- `earlybird_basic_parallel_previous_nologin` ← (경유) `earlybird_basic_nologin_repair_history`, `earlybird_basic_parallel_relationship_ready`
- `earlybird_basic_parallel_relationship_ready` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_basic_parallel_relationship_required` ← (경유) `earlybird_basic_coregent_dual_bindings`, `earlybird_basic_nologin_repair_actor`, `earlybird_basic_nologin_repair_history`, `earlybird_basic_nologin_repair_ready` 외 1
- `earlybird_basic_private_name_allows_profile_charge` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_private_name_recovery_scope` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`, `reserve_vertex_ai_budget`
- `earlybird_basic_private_name_recovery_source_key` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `earlybird_checkpoint_recovery_proven`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_profile_shortfall_allows_charge` ← `reserve_analysis_v2_provider_run`
- `earlybird_basic_profile_shortfall_batches` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_basic_profile_shortfall_proven` ← `earlybird_checkpoint_recovery_proven`
- `earlybird_basic_retained_archive_batch_authorized` ← (경유) `earlybird_basic_retained_tolerance_authorized`
- `earlybird_basic_retained_archive_batch_bindings` ← (경유) `earlybird_basic_retained_archive_batch_authorized`, `earlybird_basic_retained_tolerance_bindings`
- `earlybird_basic_retained_archive_batch_scope` ← (경유) `earlybird_basic_retained_archive_batch_authorized`, `earlybird_basic_retained_archive_batch_bindings`, `earlybird_basic_retained_tolerance_required`
- `earlybird_basic_retained_relationship_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_basic_retained_relationship_order` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_retained_relationship_source_proven` ← `earlybird_checkpoint_recovery_proven`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_retained_relationship_state` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_basic_retained_tolerance_authorized` ← `pin_original_paid_relationship_coverage_policy`
- `earlybird_basic_retained_tolerance_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_basic_retained_tolerance_current_followers` ← (경유) `earlybird_basic_retained_tolerance_authorized`
- `earlybird_basic_retained_tolerance_membership` ← `freeze_analysis_v2_relationships`
- `earlybird_basic_retained_tolerance_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_basic_retained_tolerance_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_exhausted_basic_follower_pair_order` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_exhausted_basic_follower_pair_ready` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_exhausted_basic_follower_pair_sources` ← `reserve_analysis_v2_provider_run`
- `earlybird_follower_recovery_admitted_following` ← `earlybird_relationship_evidence_recovery_ready`
- `earlybird_follower_recovery_receipts` ← `earlybird_relationship_evidence_recovery_ready`
- `earlybird_follower_recovery_scope_attempts` ← `earlybird_relationship_evidence_recovery_ready`, `enqueue_earlybird_relationship_evidence_recovery`
- `earlybird_paid_basic_coderx_following_order` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_coderx_following_ready` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_coregent_followers_allows_charge` ← `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_coregent_followers_ready` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_paid_basic_coregent_retained_order` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_coregent_retained_ready` ← (경유) `earlybird_paid_basic_coregent_followers_allows_charge`
- `earlybird_paid_basic_coregent_retained_target_ready` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_paid_basic_follower_pair_allows_charge` ← `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_follower_pair_evidence` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_paid_basic_standalone_admitted_followers` ← `earlybird_relationship_evidence_recovery_ready`, `reserve_analysis_v2_provider_run`
- `earlybird_paid_basic_standalone_follower_recovery` ← `earlybird_relationship_evidence_recovery_ready`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_paid_standard_coregent_followers_ready` ← `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_paid_standard_coregent_scope` ← `reserve_analysis_v2_provider_run`
- `earlybird_plus_1037_profile_assert_new_cost` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_plus_1037_profile_marker` ← `load_analysis_v2_ai_runtime_policy_v1`
- `earlybird_plus_1037_profile_replay_rows` ← `load_analysis_v2_ai_runtime_policy_v1`
- `earlybird_plus_1037_union_approved` ← `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `analysis_v2_result_summary_json`, `load_admin_orders_sorted`
- `earlybird_plus_1037_union_binding` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_plus_1037_union_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_plus_1037_union_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`, `resolve_earlybird_vertex_incident_provider`
- `earlybird_standard_000454_allows_private_batch_zero` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_standard_000454_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_standard_000454_expected_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_000454_private_batch_zero_key` ← `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_000454_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_000454_scope` ← `checkpoint_analysis_v2_private_names`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_000454_source_key` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_005408_private_hashes` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_005408_private_payload` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`
- `earlybird_standard_005408_scope` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_ai_runtime_policy_v1`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_005408_source_key` ← (경유) `earlybird_basic_private_name_recovery_source_key`
- `earlybird_standard_0416_coderx_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_coderx_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_coderx_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_coregent_bindings` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_coregent_ready` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_coregent_scope` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_official_archive_bindings` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_standard_0416_official_archive_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_0416_official_archive_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0416_retained_followers_proven` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0956_assert_fresh_attempt` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_standard_0956_order` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_0956_resumed_at` ← `load_analysis_v2_ai_runtime_policy_v1`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_0956_source_ready` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_0956_task_fingerprint` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_0956_unavailable_resolvers` ← `load_analysis_v2_ai_runtime_policy_v1`
- `earlybird_standard_0956_unsent_triage_proven` ← (경유) `earlybird_standard_0956_source_ready`
- `earlybird_standard_1053_coderx_binding` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_1053_coderx_ready` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_1053_coderx_required` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_1053_profile_assert_new_cost` ← `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `earlybird_standard_1053_profile_replay_rows` ← `load_analysis_v2_ai_runtime_policy_v1`
- `earlybird_standard_1053_profile_resume_started` ← `load_analysis_v2_ai_runtime_policy_v1`
- `earlybird_standard_1053_union_approved` ← `analysis_v2_complete_result_and_purge_internal`, `analysis_v2_relationship_side_json`, `analysis_v2_result_summary_json`, `load_admin_orders_sorted`
- `earlybird_standard_1053_union_binding` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`
- `earlybird_standard_1053_union_ready` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_1053_union_required` ← `checkpoint_analysis_v2_relationship_side`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `earlybird_standard_235008_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_standard_235008_allows_residual_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_standard_235008_expected_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235008_partial_profile_pin` ← (경유) `earlybird_standard_235008_partial_profile_run`, `earlybird_standard_235008_residual_checkpoint_matches`, `load_earlybird_standard_235008_rearmed_profile`
- `earlybird_standard_235008_partial_profile_run` ← (경유) `earlybird_standard_235008_allows_residual_profile_charge`, `earlybird_standard_235008_rearm_ready`, `earlybird_standard_235008_residual_checkpoint_matches`, `load_earlybird_standard_235008_rearmed_profile`
- `earlybird_standard_235008_private_ready` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`
- `earlybird_standard_235008_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235008_rearm_ready` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235008_rearm_tasks` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235008_rearmed` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `checkpoint_analysis_v2_profile_repair`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_235008_residual_checkpoint_matches` ← `checkpoint_analysis_v2_profile_repair`
- `earlybird_standard_235008_residual_identity` ← (경유) `earlybird_standard_235008_allows_residual_profile_charge`, `earlybird_standard_235008_residual_checkpoint_matches`
- `earlybird_standard_235008_scope` ← `analysis_v2_profile_repair_username_set`, `checkpoint_analysis_v2_private_names`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`, `register_paid_analysis_capacity_v1`, `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235008_source_key` ← `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_235047_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_standard_235047_expected_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235047_profile_batches` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235047_profile_membership` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235047_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235047_rearm_ready` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235047_rearm_tasks` ← `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235047_rearmed` ← `analysis_v2_profile_repair_username_set`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `load_analysis_v2_collection_context_with_policy_v2`
- `earlybird_standard_235047_rearmed_allows_profile_charge` ← (경유) `earlybird_basic_private_name_allows_profile_charge`
- `earlybird_standard_235047_rearmed_profile_receipt` ← `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `earlybird_standard_235047_scope` ← `analysis_v2_profile_repair_username_set`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`, `load_analysis_v2_collection_context_with_policy_v2`, `register_paid_analysis_capacity_v1`, `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_235047_source_key` ← (경유) `earlybird_basic_private_name_recovery_source_key`
- `earlybird_standard_profile_0101_payment` ← (경유) `earlybird_standard_profile_2345_enrolled`, `earlybird_standard_profile_2345_unsent_slots`, `earlybird_standard_profile_2345_unstarted_batch`
- `earlybird_standard_profile_0101_terminal_proof` ← `checkpoint_analysis_v2_private_names`
- `earlybird_standard_profile_0109_destination_has_pins` ← `enqueue_earlybird_standard_profile_rearm`, `resume_queued_earlybird_standard_profile_rearm`
- `earlybird_standard_profile_0109_destination_source` ← `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`, `load_earlybird_vertex_incident_profile_media`, `paid_coupon_reused_gender_resolution`
- `earlybird_standard_profile_0109_enrolled` ← `earlybird_standard_narrative_replay_proven`
- `earlybird_standard_profile_0109_media_inputs` ← `enqueue_earlybird_standard_profile_rearm`, `load_earlybird_vertex_incident_profile_media`
- `earlybird_standard_profile_0109_resolver_evidence` ← `paid_coupon_reused_gender_resolution`
- `earlybird_standard_profile_0109_reverse_likes_allowed` ← `reserve_analysis_v2_provider_run`
- `earlybird_standard_profile_0109_unavailable_triage` ← `claim_analysis_v2_scheduler_operation`, `load_earlybird_vertex_incident_profile_media`
- `earlybird_standard_profile_2345_destination_source` ← `assert_earlybird_vertex_incident_model_not_repeated`, `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_collection_context_with_policy_v2`, `load_earlybird_vertex_incident_profile_media`, `paid_coupon_reused_gender_resolution`
- `earlybird_standard_profile_2345_enrolled` ← `earlybird_standard_narrative_replay_proven`
- `earlybird_standard_profile_2345_fresh_candidates` ← `load_earlybird_vertex_incident_profile_media`
- `earlybird_standard_profile_2345_known_unavailable` ← `claim_analysis_v2_scheduler_operation`, `load_earlybird_vertex_incident_profile_media`
- `earlybird_standard_profile_2345_scheduler_allowed` ← `claim_analysis_v2_scheduler_operation`
- `earlybird_standard_profile_2345_unsent_slots` ← (경유) `earlybird_standard_profile_2345_fresh_candidates`, `earlybird_standard_profile_2345_scheduler_allowed`
- `earlybird_standard_profile_2345_unstarted_batch` ← `load_earlybird_vertex_incident_profile_media`
- `finish_paid_basic_010351_signed_recovery` ← 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts`
- `finish_paid_basic_1601_feature_replay` ← 앱 `lib/services/analysis/v2-paid-basic-1601-feature-recovery.ts`
- `finish_paid_basic_204532_archive_preflight_v1` ← `finish_earlybird_vertex_incident_preflight`
- `finish_paid_basic_2047_feature_replays` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `list_unsent_paid_basic_2047_feature_replays` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `list_unsent_paid_basic_2047_first_triage` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `list_unsent_paid_basic_2047_followup_features` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `load_earlybird_standard_235008_rearmed_profile` ← 앱 `lib/services/analysis/v2-collection-executors.ts`, `checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1`
- `load_earlybird_standard_235047_aborted_profile` ← 앱 `lib/services/analysis/v2-collection-executors.ts`
- `load_earlybird_standard_235047_rearmed_profile` ← 앱 `lib/services/analysis/v2-collection-executors.ts`
- `load_paid_basic_010351_signed_recovery` ← 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts`
- `load_paid_basic_1601_feature_replay_input` ← 앱 `lib/services/analysis/v2-paid-basic-1601-feature-recovery.ts`
- `load_paid_basic_1939_partner_archive_v1` ← 앱 `lib/services/analysis/v2-ai-scoring-stage-store.ts`
- `load_paid_basic_1939_profile_worker_v1` ← `load_earlybird_vertex_incident_profile_media`
- `load_paid_basic_1939_retained_profile_source_v1` ← (경유) `apply_paid_basic_1939_successor_review_v1`, `load_paid_basic_1939_profile_worker_v1`, `rehydrate_paid_basic_1939_profile_batch_v1`
- `load_paid_basic_1939_reverse_archive_v1` ← 앱 `lib/services/analysis/v2-ai-scoring-runtime-deps.ts`
- `load_paid_basic_204532_profile_worker_v1` ← `load_earlybird_vertex_incident_profile_media`
- `load_paid_basic_2047_feature_materialization` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-materialization.ts`
- `load_paid_basic_2047_feature_replay_inputs` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `load_paid_basic_2047_first_triage_inputs` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `load_paid_basic_2047_followup_feature_inputs` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `load_paid_basic_2047_saved_feature_inputs` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `load_paid_basic_233538_profile_worker_v1` ← `load_earlybird_vertex_incident_profile_media`
- `load_paid_basic_233538_retained_source_v1` ← (경유) `apply_paid_basic_233538_successor_review_v1`, `load_paid_basic_233538_profile_worker_v1`, `rehydrate_paid_basic_233538_profile_batch_v1`
- `load_paid_basic_233538_saved_reverse_v1` ← (경유) `load_paid_basic_1939_reverse_archive_v1`
- `load_paid_basic_profile_010351_recovery` ← (경유) `load_paid_basic_profile_0152_recovery`
- `load_paid_basic_profile_0152_recovery` ← (경유) `load_paid_basic_profile_0454_recovery`
- `load_paid_basic_profile_0454_recovery` ← (경유) `load_paid_basic_profile_2047_recovery`
- `load_paid_basic_profile_1145_recovery` ← 앱 `lib/services/analysis/v2-paid-coupon-media-recovery.ts`
- `load_paid_basic_profile_142023_recovery` ← (경유) `load_paid_basic_profile_0454_recovery`
- `load_paid_basic_profile_2047_recovery` ← (경유) `load_paid_basic_profile_1145_recovery`
- `load_paid_standard_profile_005408_recovery` ← (경유) `load_paid_basic_profile_010351_recovery`
- `load_recovered_paid_gender_partner_operation` ← 앱 `lib/services/analysis/v2-ai-scoring-stage-store.ts`
- `materialize_paid_basic_010351_results` ← `apply_analysis_v2_paid_gender_review`
- `materialize_paid_basic_1601_feature_replay` ← `apply_analysis_v2_paid_gender_review`
- `materialize_paid_basic_2047_signed_features` ← `apply_analysis_v2_paid_gender_review`
- `paid_basic_010351_claim_open` ← `authorize_analysis_v2_vertex_dispatch_v1`
- `paid_basic_010351_feature_scope_size` ← `analysis_v2_result_partner_safety_row_matches`, `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_010351_media_manifest` ← (경유) `paid_basic_010351_signed_scope`
- `paid_basic_010351_original_result_available` ← (경유) `bind_paid_basic_010351_operation`, `paid_basic_010351_claim_open`
- `paid_basic_010351_protected_sha` ← (경유) `paid_basic_010351_claim_open`, `paid_basic_010351_review_unchanged`
- `paid_basic_010351_results_for_batch` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_basic_010351_review_unchanged` ← `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_010351_settled_checkpoint` ← `analysis_v2_result_partner_safety_row_matches`
- `paid_basic_010351_signed_scope` ← (경유) `bind_paid_basic_010351_operation`, `load_paid_basic_010351_signed_recovery`, `paid_basic_010351_claim_open`, `seal_paid_basic_010351_operation`
- `paid_basic_010351_triage_projection_matches` ← (경유) `paid_basic_1952_profile_only_source_triage`, `seal_paid_basic_010351_operation`
- `paid_basic_1601_feature_replay_checkpoint` ← `analysis_v2_result_partner_safety_row_matches`
- `paid_basic_1601_feature_replay_for_batch` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_basic_1601_feature_replay_open` ← `authorize_analysis_v2_vertex_dispatch_v1`
- `paid_basic_1601_feature_review_unchanged` ← `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_1700_signed_review_order` ← `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_1920_join_receipts_match` ← `resume_saved_paid_gender_review`
- `paid_basic_1939_gender_review_for_batch_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_basic_1939_partner_archive_v1` ← `analysis_v2_ai_fallback_evidence_matches`, `analysis_v2_result_partner_safety_row_matches`, `load_analysis_v2_ai_preparation`
- `paid_basic_1939_private_archive_v1` ← `checkpoint_analysis_v2_private_names`
- `paid_basic_1939_provider_digest_v1` ← (경유) `paid_basic_1939_reverse_archive_v1`
- `paid_basic_1939_replay_marker_v1` ← `earlybird_checkpoint_recovery_proven`
- `paid_basic_1939_replay_scope_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `authorize_analysis_v2_vertex_dispatch_v1`, `load_analysis_v2_profile_ai_stage_batches`, `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `paid_basic_1939_replay_was_registered_v1` ← `analysis_v2_result_partner_safety_row_matches`, `assert_earlybird_vertex_incident_model_not_repeated`, `authorize_analysis_v2_vertex_dispatch_v1`, `checkpoint_analysis_v2_private_names`, `load_analysis_v2_ai_preparation`, `load_analysis_v2_profile_ai_stage_batches`, `load_earlybird_vertex_incident_profile_media`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`, `reserve_vertex_ai_budget`
- `paid_basic_1939_reused_feature_source_v1` ← `analysis_v2_feature_reuse_matches`
- `paid_basic_1939_reverse_archive_v1` ← (경유) `load_paid_basic_1939_reverse_archive_v1`
- `paid_basic_1952_profile_only_candidate` ← (경유) `paid_basic_1952_profile_only_scope`
- `paid_basic_1952_profile_only_feature_approved` ← (경유) `bind_paid_basic_010351_operation`, `paid_basic_1952_profile_only_original_used`
- `paid_basic_1952_profile_only_ledger` ← (경유) `paid_basic_1952_profile_only_open`
- `paid_basic_1952_profile_only_open` ← (경유) `paid_basic_010351_claim_open`, `paid_basic_010351_review_unchanged`, `paid_basic_1952_profile_only_scope`
- `paid_basic_1952_profile_only_order` ← `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_1952_profile_only_original_used` ← (경유) `paid_basic_010351_original_result_available`
- `paid_basic_1952_profile_only_rejected_feature_sha` ← (경유) `paid_basic_1952_profile_only_feature_approved`
- `paid_basic_1952_profile_only_roster_unchanged` ← (경유) `paid_basic_1952_profile_only_open`
- `paid_basic_1952_profile_only_scope` ← (경유) `paid_basic_010351_signed_scope`, `seal_paid_basic_010351_operation`
- `paid_basic_1952_profile_only_source_triage` ← (경유) `bind_paid_basic_010351_operation`, `seal_paid_basic_010351_operation`
- `paid_basic_1952_saved_feature_media_live` ← (경유) `paid_basic_1952_saved_media_for_batch`
- `paid_basic_1952_saved_media_for_batch` ← (경유) `paid_basic_010351_results_for_batch`
- `paid_basic_204532_archive_adoption_ready_v1` ← `earlybird_provider_run_adoption_ready`
- `paid_basic_204532_archive_scope_v1` ← `analysis_v2_feature_reuse_matches`, `authorize_analysis_v2_vertex_dispatch_v1`, `claim_analysis_v2_scheduler_operation`, `paid_coupon_profile_replay_load_adoption`, `reserve_vertex_ai_budget`
- `paid_basic_204532_archive_was_registered_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `authorize_analysis_v2_vertex_dispatch_v1`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_ai_runtime_policy_v1`, `load_analysis_v2_collection_context_with_policy_v2`, `load_earlybird_vertex_incident_profile_media`, `paid_coupon_profile_replay_load_adoption`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`, `reserve_vertex_ai_budget`, `resolve_analysis_v2_recovery_provider_run`
- `paid_basic_204532_cancelled_correction_hold_v1` ← `reserve_vertex_ai_budget`
- `paid_basic_204532_downstream_unstarted_v1` ← `authorize_analysis_v2_vertex_dispatch_v1`
- `paid_basic_204532_feature_correction_allowed_v1` ← (경유) `paid_basic_204532_model_allowed_v1`
- `paid_basic_204532_first_reverse_allowed_v1` ← `reserve_analysis_v2_provider_run`
- `paid_basic_204532_media_seal_matches_v1` ← (경유) `finish_paid_basic_204532_archive_preflight_v1`, `paid_basic_204532_archive_adoption_ready_v1`, `paid_basic_204532_archive_scope_v1`
- `paid_basic_204532_model_allowed_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `claim_analysis_v2_scheduler_operation`, `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `paid_basic_204532_private_result_matches_v1` ← `checkpoint_analysis_v2_private_names`
- `paid_basic_204532_profile_source_v1` ← (경유) `apply_paid_basic_204532_successor_review_v1`, `load_paid_basic_204532_profile_worker_v1`
- `paid_basic_204532_provider_digest_v1` ← (경유) `paid_basic_204532_source_proof_v1`
- `paid_basic_204532_provider_sources_v1` ← `paid_coupon_profile_replay_load_adoption`
- `paid_basic_204532_review_for_batch_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_basic_204532_saved_private_v1` ← `claim_analysis_v2_scheduler_operation`
- `paid_basic_204532_source_proof_v1` ← (경유) `finish_paid_basic_204532_archive_preflight_v1`, `paid_basic_204532_archive_adoption_ready_v1`, `paid_basic_204532_archive_scope_v1`, `paid_basic_204532_profile_source_v1`
- `paid_basic_2047_annotate_omitted_feature` ← (경유) `paid_basic_2047_signed_features_for_batch`
- `paid_basic_2047_c_rejected_receipt_v1` ← (경유) `paid_basic_2047_followup_feature_source_v1`
- `paid_basic_2047_current_followup_source` ← (경유) `assert_paid_basic_2047_followup_feature_reservation`, `load_paid_basic_2047_followup_feature_inputs`, `load_paid_basic_2047_saved_feature_inputs`, `paid_basic_2047_one_feature_registered` 외 1
- `paid_basic_2047_feature_replay_open` ← `authorize_analysis_v2_vertex_dispatch_v1`
- `paid_basic_2047_feature_review_unchanged` ← (경유) `paid_basic_2047_feature_replay_open`, `paid_basic_2047_first_triage_scope`, `paid_basic_2047_followup_feature_source_v1`
- `paid_basic_2047_first_feature_source_unused` ← (경유) `assert_paid_basic_2047_feature_replay_reservation`, `assert_paid_basic_2047_followup_feature_reservation`, `list_unsent_paid_basic_2047_followup_features`, `paid_basic_2047_followup_feature_source_v1`
- `paid_basic_2047_first_triage_prior_unused` ← (경유) `assert_paid_basic_2047_first_triage_reservation`, `list_unsent_paid_basic_2047_first_triage`
- `paid_basic_2047_first_triage_scope` ← (경유) `assert_paid_basic_2047_first_triage_reservation`, `finish_paid_basic_2047_feature_replays`, `list_unsent_paid_basic_2047_first_triage`, `load_paid_basic_2047_first_triage_inputs` 외 2
- `paid_basic_2047_first_triage_source` ← (경유) `paid_basic_2047_first_triage_scope`, `paid_basic_2047_followup_feature_source_v1`
- `paid_basic_2047_followup_feature_source_v1` ← (경유) `paid_basic_2047_current_followup_source`, `paid_basic_2047_followup_registered_v1`
- `paid_basic_2047_followup_registered_v1` ← (경유) `paid_basic_2047_feature_replay_open`
- `paid_basic_2047_g7_rejection_sha` ← (경유) `paid_basic_2047_current_followup_source`, `paid_basic_2047_omitted_candidate`
- `paid_basic_2047_omitted_candidate` ← `analysis_v2_populate_result_gender_stats`
- `paid_basic_2047_one_feature_marker` ← (경유) `finish_paid_basic_2047_feature_replays`, `paid_basic_2047_current_followup_source`, `reap_stale_paid_basic_2047_feature_replays`
- `paid_basic_2047_one_feature_registered` ← (경유) `paid_basic_2047_feature_replay_open`, `paid_basic_2047_signed_materialization_open`
- `paid_basic_2047_pre_dispatch_cancel_sha256` ← (경유) `list_unsent_paid_basic_2047_feature_replays`
- `paid_basic_2047_retained_triage_for_review` ← (경유) `load_paid_basic_2047_feature_materialization`, `materialize_paid_basic_2047_signed_features`, `seal_paid_basic_2047_feature_materialization`
- `paid_basic_2047_saved_six_marker` ← (경유) `finish_paid_basic_2047_feature_replays`, `paid_basic_2047_omitted_candidate`, `reap_stale_paid_basic_2047_feature_replays`
- `paid_basic_2047_scoring_decisions` ← `analysis_v2_paid_gender_review_for_batch`, `apply_analysis_v2_paid_gender_review`
- `paid_basic_2047_settled_feature_checkpoint` ← `analysis_v2_result_partner_safety_row_matches`
- `paid_basic_2047_signed_features_for_batch` ← `analysis_v2_paid_gender_review_for_batch`
- `paid_basic_2047_signed_materialization_open` ← (경유) `load_paid_basic_2047_feature_materialization`, `load_paid_basic_2047_saved_feature_inputs`
- `paid_basic_2047_signed_review_matches` ← `apply_analysis_v2_paid_gender_review`, `resume_saved_paid_gender_review`
- `paid_basic_233538_gender_review_for_batch_v1` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_basic_233538_ledger_sha_v1` ← (경유) `paid_basic_233538_replay_marker_v1`
- `paid_basic_233538_model_allowed_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `paid_basic_233538_private_fallback_v1` ← `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`
- `paid_basic_233538_provider_digest_v1` ← (경유) `paid_basic_233538_replay_marker_v1`
- `paid_basic_233538_replay_marker_v1` ← `earlybird_checkpoint_recovery_proven`
- `paid_basic_233538_replay_scope_v1` ← `analysis_v2_feature_reuse_matches`, `reserve_analysis_v2_provider_run`
- `paid_basic_233538_replay_was_registered_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_earlybird_vertex_incident_profile_media`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`, `reserve_vertex_ai_budget`
- `paid_basic_233538_reverse_binding_sha_v1` ← (경유) `load_paid_basic_233538_saved_reverse_v1`
- `paid_basic_233538_reverse_rearm_key_v1` ← `reserve_analysis_v2_provider_run`
- `paid_narrative_alias_task_hash` ← `resume_queued_paid_narrative`
- `paid_plus_010417_archive_receipts_v1` ← (경유) `paid_plus_010417_archive_source_v1`, `read_paid_plus_010417_archive_adoption_v1`, `resolve_paid_plus_010417_archive_provider_v1`
- `paid_plus_010417_archive_registration_v1` ← `complete_analysis_v2_preflight_admission`, `earlybird_checkpoint_recovery_proven`, `earlybird_provider_run_adoption_ready`
- `paid_plus_010417_archive_scope_v1` ← `checkpoint_analysis_v2_dag_manifest`, `lock_analysis_v2_profile_plan_job`, `reserve_vertex_ai_budget`
- `paid_plus_010417_archive_source_v1` ← (경유) `paid_plus_010417_archive_registration_v1`
- `paid_plus_010417_archive_was_registered_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `checkpoint_analysis_v2_dag_manifest`, `checkpoint_analysis_v2_private_names`, `claim_analysis_v2_scheduler_operation`, `load_analysis_v2_ai_runtime_policy_v1`, `paid_coupon_profile_replay_load_adoption`, `reserve_analysis_v2_ai_attempt`, `reserve_analysis_v2_provider_run`, `reserve_vertex_ai_budget`, `resolve_analysis_v2_recovery_provider_run`
- `paid_plus_010417_cancelled_hold_v1` ← `reserve_vertex_ai_budget`
- `paid_plus_010417_first_reverse_allowed_v1` ← `reserve_analysis_v2_provider_run`
- `paid_plus_010417_new_model_allowed_v1` ← `assert_earlybird_vertex_incident_model_not_repeated`, `claim_analysis_v2_scheduler_operation`, `reserve_analysis_v2_ai_attempt`, `reserve_vertex_ai_budget`
- `paid_plus_010417_private_matches_v1` ← `checkpoint_analysis_v2_private_names`
- `paid_plus_010417_saved_private_v1` ← `claim_analysis_v2_scheduler_operation`
- `paid_standard_2040_aborted_relationship_sha` ← (경유) `paid_standard_2040_relationship_claim`
- `paid_standard_2040_details_post_marker` ← (경유) `paid_standard_2040_details_post_proven`
- `paid_standard_2040_details_post_proven` ← (경유) `paid_standard_2040_relationship_target_sha`, `paid_standard_2040_target_post_claim`
- `paid_standard_2040_g2_profile_receipt_sha` ← (경유) `paid_standard_2040_details_post_proven`, `paid_standard_2040_target_post_proof`
- `paid_standard_2040_g3_marker_sha` ← (경유) `paid_standard_2040_details_post_proven`
- `paid_standard_2040_relationship_bindings` ← `freeze_analysis_v2_relationships`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_relationship_claim` ← `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_relationship_marker_key` ← `load_analysis_v2_collection_context_with_policy_v2`
- `paid_standard_2040_relationship_target_sha` ← (경유) `paid_standard_2040_relationship_claim`
- `paid_standard_2040_saved_coverage_for_gates` ← `load_analysis_v2_profile_ai_stage_batches`
- `paid_standard_2040_saved_coverage_key` ← (경유) `paid_standard_2040_saved_coverage_for_gates`
- `paid_standard_2040_saved_coverage_sha` ← (경유) `paid_standard_2040_saved_coverage_for_gates`
- `paid_standard_2040_target_claim` ← `checkpoint_analysis_v2_profile_fallback`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_interaction_key` ← `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_marker_key` ← (경유) `paid_standard_2040_target_mode`
- `paid_standard_2040_target_mode` ← `checkpoint_analysis_v2_profile_fallback`, `freeze_analysis_v2_relationships`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_order` ← (경유) `paid_standard_2040_g2_profile_receipt_sha`, `paid_standard_2040_relationship_bindings`, `paid_standard_2040_relationship_target_sha`, `paid_standard_2040_saved_coverage_for_gates` 외 4
- `paid_standard_2040_target_original` ← `checkpoint_analysis_v2_profile_fallback`
- `paid_standard_2040_target_post_binding` ← `checkpoint_analysis_v2_profile_fallback`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_post_claim` ← `checkpoint_analysis_v2_profile_fallback`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_post_marker` ← (경유) `paid_standard_2040_g3_marker_sha`, `paid_standard_2040_target_post_proof`
- `paid_standard_2040_target_post_proof` ← `checkpoint_analysis_v2_profile_fallback`, `load_analysis_v2_collection_context_with_policy_v2`, `reserve_analysis_v2_provider_run`
- `paid_standard_2040_target_repair_run` ← `checkpoint_analysis_v2_profile_fallback`, `reserve_analysis_v2_provider_run`
- `read_paid_plus_010417_archive_adoption_v1` ← `paid_coupon_profile_replay_load_adoption`
- `reap_stale_paid_basic_010351_signed_recovery` ← 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts`
- `reap_stale_paid_basic_1601_feature_replay` ← 앱 `lib/services/analysis/v2-paid-basic-1601-feature-recovery.ts`
- `reap_stale_paid_basic_2047_feature_replays` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-recovery.ts`
- `rehydrate_paid_basic_1939_profile_batch_v1` ← (경유) `load_paid_basic_1939_profile_worker_v1`
- `rehydrate_paid_basic_233538_profile_batch_v1` ← (경유) `load_paid_basic_233538_profile_worker_v1`
- `resolve_paid_basic_204532_archive_provider_v1` ← `resolve_analysis_v2_recovery_provider_run`
- `resolve_paid_plus_010417_archive_provider_v1` ← `resolve_analysis_v2_recovery_provider_run`
- `retained_paid_gender_partner_success` ← (경유) `load_recovered_paid_gender_partner_operation`
- `seal_paid_basic_010351_operation` ← 앱 `lib/services/analysis/v2-paid-basic-010351-recovery.ts`
- `seal_paid_basic_1601_feature_replay` ← 앱 `lib/services/analysis/v2-paid-basic-1601-feature-recovery.ts`
- `seal_paid_basic_2047_feature_materialization` ← 앱 `lib/services/analysis/v2-paid-basic-2047-feature-materialization.ts`

</details>

## 롤백

권한이 실제로 바뀌는 것은 6개뿐이다. 되돌리려면:

```sql
GRANT EXECUTE ON FUNCTION public.bind_paid_basic_1601_feature_replay(uuid,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.resume_paid_gender_partner_input(uuid,integer,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.start_paid_basic_1601_feature_replay(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.start_paid_basic_2047_feature_replays(uuid) TO service_role;
```

나머지 54개는 원래도 소유자 전용이라 되돌릴 권한이 없다. 표시를 지우려면 `COMMENT ON FUNCTION ... IS NULL`.

## 2단계 (DROP) 계획 — 2026-12-22 이후

1. **권한 오류 로그 먼저 확인**: Postgres 로그에서 이 60개 이름이 들어간 `permission denied for function`(SQLSTATE `42501`)을 찾는다. PostgREST(API) 로그의 `/rest/v1/rpc/<이름>` 401/403/404도 같이 본다. 하나라도 있으면 원인을 찾기 전에는 지우지 않는다.
2. **드리프트 재확인**: 이 migration 가드와 같은 SELECT를 다시 돌려 목록 밖 호출자 0, 의존 객체 0, 표시 COMMENT 60개, 소유자 외 권한 0을 확인한다.
3. **DROP**: 60개는 서로만 부르므로 한 트랜잭션에서 지운다(호출자 → 피호출자 순, 또는 `DROP FUNCTION` 한 문장에 함께). `DROP ... RESTRICT`(기본값)로 두어 예상 못 한 의존이 있으면 실패하게 한다. 같은 가드를 앞에 둔다.
4. **유지 401개는 그대로 지울 수 없다**: 범용 함수(`reserve_analysis_v2_provider_run` 등)에서 주문 전용 분기를 빼는 재정의, CHECK 제약 두 개 재작성, 앱의 주문 전용 모듈 제거가 먼저다. 그 뒤 이 문서 방법으로 다시 분류한다. 주문 전용 분기를 빼면 그 주문의 과거 결과 검증 경로도 사라지므로, 결과 확정이 끝났는지(완료 주문은 재실행 대상이 아님)를 함께 확인한다.
5. **12-03 이전 생성분과 범용 이름 도구**(`resume_saved_paid_gender_review`, `paid_purged_apify_reimport_*` 묶음, `apply_unpublished_paid_relationship_coverage` 등)는 이번 범위 밖이다. 2단계에서 따로 판단한다.
6. migration 파일은 이력이므로 지우지 않는다. 회수·삭제 함수를 쓰는 pglite 테스트는 2단계 PR에서 함께 정리한다.

