/**
 * One place that sorts every paid-pipeline failure code into a small set of
 * categories. Each category says how the pipeline treats it (retry policy), how
 * loud it is (severity) and who is told (alert route).
 *
 * Additive only: stored codes are never renamed or rewritten. Readers (the
 * worker log, the paid alert, the console and the failure ledger reader) map a
 * stored code through `categorizeAnalysisFailureCode` at read time. A code no
 * table or rule knows lands in `unclassified`, which the v2 worker retries a
 * bounded number of times before it fails the order.
 *
 * Pure module: no server-only imports, so the console can use it too.
 */

export type AnalysisFailureRetryPolicy =
    /** Retried with queue backoff, bounded by the job attempt limit. */
    | 'retry_bounded'
    /** Parked without spending a job attempt (capacity or scheduler wait). */
    | 'wait'
    /** Terminal on the first occurrence. */
    | 'fail_fast'
    /** The delivery is stale; the live owner carries on and this one is dropped. */
    | 'drop';

export type AnalysisFailureSeverity = 'info' | 'warn' | 'error' | 'critical';

/** `operator_urgent` means every order is likely affected, not just this one. */
export type AnalysisFailureAlertRoute = 'none' | 'operator' | 'operator_urgent';

export interface AnalysisFailureCategoryDefinition {
    readonly label: string;
    readonly description: string;
    readonly retryPolicy: AnalysisFailureRetryPolicy;
    readonly severity: AnalysisFailureSeverity;
    readonly alertRoute: AnalysisFailureAlertRoute;
}

export const ANALYSIS_FAILURE_CATEGORIES = Object.freeze({
    transient_infra: {
        label: '일시적 인프라 오류',
        description: 'DB·저장소·네트워크가 잠시 응답하지 않았습니다.',
        retryPolicy: 'retry_bounded',
        severity: 'warn',
        alertRoute: 'none',
    },
    transient_provider: {
        label: '외부 서비스 일시 오류',
        description: '수집·미디어 제공자가 잠시 응답하지 않았습니다.',
        retryPolicy: 'retry_bounded',
        severity: 'warn',
        alertRoute: 'none',
    },
    capacity_wait: {
        label: '용량·속도 제한 대기',
        description: '동시 실행 슬롯이나 호출 속도 제한이 풀리기를 기다립니다.',
        retryPolicy: 'wait',
        severity: 'info',
        alertRoute: 'none',
    },
    dependency_wait: {
        label: '선행 단계 대기',
        description: '앞 단계 결과나 정리 작업이 아직 끝나지 않았습니다.',
        retryPolicy: 'retry_bounded',
        severity: 'info',
        alertRoute: 'none',
    },
    stale_delivery: {
        label: '만료·중복 실행',
        description: '다른 실행이 이미 작업을 가졌거나 요청이 끝났습니다. 이 전달만 버립니다.',
        retryPolicy: 'drop',
        severity: 'info',
        alertRoute: 'none',
    },
    ai_output_rejected: {
        label: 'AI 응답 검증 실패',
        description: 'AI 응답이 검증 규칙을 통과하지 못했습니다.',
        retryPolicy: 'retry_bounded',
        severity: 'warn',
        alertRoute: 'none',
    },
    budget_exhausted: {
        label: '내부 예산 소진',
        description: '실행·주문·일일 예산처럼 서비스가 정한 지출 한도를 다 썼습니다.',
        retryPolicy: 'fail_fast',
        severity: 'critical',
        alertRoute: 'operator_urgent',
    },
    provider_billing_limit: {
        label: '외부 서비스 결제·한도 소진',
        description: '외부 제공자 계정이나 키의 크레딧·지출 한도가 찼습니다(MonoGPT HTTP 402, Apify 사용 한도). 운영자가 한도를 올리기 전에는 재시도해도 성공하지 않습니다.',
        retryPolicy: 'fail_fast',
        severity: 'critical',
        alertRoute: 'operator_urgent',
    },
    provider_failed: {
        label: '외부 수집·AI 호출 실패',
        description: '제공자가 요청을 거절했거나 실행이 실패·시간 초과로 끝났습니다.',
        retryPolicy: 'fail_fast',
        severity: 'error',
        alertRoute: 'operator',
    },
    provider_ambiguous: {
        label: '과금 여부 불확실',
        description: '호출이 나갔는지 확정할 수 없어 중복 과금을 막으려고 멈췄습니다.',
        retryPolicy: 'fail_fast',
        severity: 'error',
        alertRoute: 'operator',
    },
    data_coverage: {
        label: '수집 데이터 부족',
        description: '수집된 프로필·게시물·관계가 분석 기준에 모자랍니다.',
        retryPolicy: 'fail_fast',
        severity: 'error',
        alertRoute: 'operator',
    },
    target_unavailable: {
        label: '분석 대상 접근 불가',
        description: '대상 계정이 없거나 비공개로 바뀌었거나 읽을 수 없습니다.',
        retryPolicy: 'fail_fast',
        severity: 'warn',
        alertRoute: 'operator',
    },
    policy_gate: {
        label: '품질·정책 기준 미달',
        description: '성별 판정률·제외 규칙·요금제 등 공개 기준을 통과하지 못했습니다.',
        retryPolicy: 'fail_fast',
        severity: 'warn',
        alertRoute: 'operator',
    },
    config_auth: {
        label: '설정·인증 오류',
        description: '환경 설정·자격 증명·배포 구성이 맞지 않습니다.',
        retryPolicy: 'fail_fast',
        severity: 'critical',
        alertRoute: 'operator_urgent',
    },
    contract_drift: {
        label: '단계 간 데이터 불일치',
        description: '저장된 입력·체크포인트·형식이 기대와 다릅니다.',
        retryPolicy: 'fail_fast',
        severity: 'error',
        alertRoute: 'operator',
    },
    internal_invariant: {
        label: '내부 상태 오류',
        description: '있어야 할 단계·데이터·핸들러가 없습니다. 코드 결함일 가능성이 큽니다.',
        retryPolicy: 'fail_fast',
        severity: 'critical',
        alertRoute: 'operator_urgent',
    },
    retry_exhausted: {
        label: '재시도 소진',
        description: '일시 오류가 허용 횟수 안에 풀리지 않았습니다.',
        retryPolicy: 'fail_fast',
        severity: 'error',
        alertRoute: 'operator',
    },
    unclassified: {
        label: '미분류 오류',
        description: '아는 규칙에 맞지 않는 오류입니다. 정해진 횟수만 다시 시도합니다.',
        retryPolicy: 'retry_bounded',
        severity: 'error',
        alertRoute: 'operator',
    },
} as const satisfies Record<string, AnalysisFailureCategoryDefinition>);

export type AnalysisFailureCategory = keyof typeof ANALYSIS_FAILURE_CATEGORIES;

export const ANALYSIS_FAILURE_CATEGORY_IDS = Object.freeze(
    Object.keys(ANALYSIS_FAILURE_CATEGORIES) as AnalysisFailureCategory[],
);

type PlacedCategory = Exclude<AnalysisFailureCategory, 'unclassified'>;

/**
 * Every code the v2 worker can record (`v2-worker-error-codes.ts`), placed by hand.
 * A test checks this table against the worker registry and the worker's own
 * retry disposition, so a new worker code must be placed here.
 */
const WORKER_CODE_CATEGORIES: Readonly<Record<PlacedCategory, readonly string[]>> = {
    transient_infra: [
        'AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR',
        'AI_RESULT_PERSISTENCE_ERROR',
        'ANALYSIS_PERSISTENCE_ERROR',
        'ANALYSIS_V2_ACTIVE_PROFILE_HEARTBEAT_UNAVAILABLE',
        'ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR',
        'ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR',
        'ANALYSIS_V2_AI_SCORING_STAGE_PERSISTENCE_ERROR',
        'ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR',
        'ANALYSIS_V2_COLLECTION_CONTEXT_INVALID_RESULT',
        'ANALYSIS_V2_COLLECTION_CONTEXT_PERSISTENCE_ERROR',
        'ANALYSIS_V2_COLLECTION_CONTEXT_RPC_PERSISTENCE_ERROR',
        'ANALYSIS_V2_DAG_STATE_PERSISTENCE_ERROR',
        'ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR',
        'ANALYSIS_V2_GEMINI_LEASE_PERSISTENCE_ERROR',
        'ANALYSIS_V2_GENDER_RESOLUTION_CUTOFF_PERSISTENCE_ERROR',
        'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR',
        'ANALYSIS_V2_MEDIA_ARTIFACT_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR',
        'ANALYSIS_V2_PROFILE_CONSUMER_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROFILE_GENDER_PLAN_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROGRESS_CONFLICT',
        'ANALYSIS_V2_PROGRESS_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_ADMISSION_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_STATEMENT_TIMEOUT',
        'ANALYSIS_V2_PROVIDER_RUN_AMBIGUITY_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_COST_START_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_COST_TERMINAL_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_REJECTION_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_RESERVATION_PERSISTENCE_ERROR',
        'ANALYSIS_V2_RESULT_IMAGE_PERSISTENCE_ERROR',
        'ANALYSIS_V2_RESULT_PERSISTENCE_ERROR',
        'ANALYSIS_V2_SCHEDULER_OPERATION_PERSISTENCE_ERROR',
        'ANALYSIS_V2_SOURCE_MEDIA_ARCHIVE_OBJECT_ERROR',
        'ANALYSIS_V2_TRANSIENT_TRANSPORT_ERROR',
        'DEV_STANDARD_ARCHIVE_STORAGE_RETRY',
        'PROFILE_FETCH_PERSISTENCE_ERROR',
    ],
    transient_provider: [
        'ANALYSIS_V2_MEDIA_PREPARATION_TRANSIENT',
        'ANALYSIS_V2_PROFILE_PROVIDER_RUN_RETRYABLE_OUTCOME',
        'SCRAPING_DATASET_TRANSIENT_ERROR',
        'SCRAPING_RUN_PENDING_ERROR',
    ],
    capacity_wait: [
        'AI_RATE_LIMIT_ERROR',
        'ANALYSIS_V2_AI_CAPACITY_PENDING',
        'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT',
        'ANALYSIS_V2_AI_QUARANTINE_ACTIVE',
        'ANALYSIS_V2_PROVIDER_ADMISSION_CAPACITY_PENDING',
        'PROVIDER_RATE_LIMITED',
    ],
    dependency_wait: [
        'ANALYSIS_V2_AI_ATTEMPT_NOT_READY',
        'ANALYSIS_V2_AI_RESULT_NOT_READY',
        'ANALYSIS_V2_AI_RESULT_RECOVERY_PENDING',
        'ANALYSIS_V2_FINALIZE_NOT_READY',
        'ANALYSIS_V2_JOB_DEPENDENCY_NOT_READY',
        'ANALYSIS_V2_PRIMARY_JOIN_NOT_READY',
        'ANALYSIS_V2_PROFILE_AI_BATCH_NOT_READY',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY',
        'ANALYSIS_V2_PROFILE_CONSUMER_NOT_READY',
        'ANALYSIS_V2_PROFILE_CONSUMER_READ_TIMEOUT',
        'ANALYSIS_V2_PROFILE_CONSUMER_RETRYABLE_OUTCOME',
        'ANALYSIS_V2_PROVIDER_ADMISSION_RELEASE_REQUIRED',
        'ANALYSIS_V2_PROVIDER_ADMISSION_RENEW_REQUIRED',
        'ANALYSIS_V2_PROVIDER_ADMISSION_RESOLUTION_PENDING',
        'ANALYSIS_V2_PROVIDER_RUN_ALREADY_RESERVED',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_NOT_READY',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED',
        'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_NOT_READY',
        'ANALYSIS_V2_RELATIONSHIP_EVIDENCE_NOT_READY',
        'ANALYSIS_V2_RELATIONSHIP_NOT_READY',
        'ANALYSIS_V2_RESULT_IMAGE_MANIFEST_NOT_READY',
        'ANALYSIS_V2_RESULT_IMAGE_SOURCE_NOT_READY',
        'ANALYSIS_V2_RESULT_NOT_READY',
        'ANALYSIS_V2_SCREENING_NOT_READY',
        'ANALYSIS_V2_STAGE_CHECKPOINT_NOT_VISIBLE',
        'ANALYSIS_V2_TARGET_EVIDENCE_NOT_READY',
        'ANALYSIS_V2_TARGET_PROFILE_NOT_READY',
    ],
    stale_delivery: [
        'ANALYSIS_V2_AI_ATTEMPT_FENCE_MISMATCH',
        'ANALYSIS_V2_AI_ATTEMPT_JOB_FENCE_MISMATCH',
        'ANALYSIS_V2_AI_RESULT_FENCE_MISMATCH',
        'ANALYSIS_V2_AI_SCORING_STAGE_FENCE_MISMATCH',
        'ANALYSIS_V2_COLLECTION_CONTEXT_FENCE_MISMATCH',
        'ANALYSIS_V2_DAG_STATE_FENCE_MISMATCH',
        'ANALYSIS_V2_EVIDENCE_FENCE_MISMATCH',
        'ANALYSIS_V2_GEMINI_LEASE_FENCE_MISMATCH',
        'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH',
        'ANALYSIS_V2_JOB_LEASE_LOST',
        'ANALYSIS_V2_MEDIA_ARTIFACT_CLEANUP_FENCE_MISMATCH',
        'ANALYSIS_V2_MEDIA_ARTIFACT_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_CONSUMER_FENCE_MISMATCH',
        'ANALYSIS_V2_PROGRESS_FENCE_MISMATCH',
        'ANALYSIS_V2_PROVIDER_RUN_FENCE_MISMATCH',
        'ANALYSIS_V2_RESULT_FENCE_MISMATCH',
        'ANALYSIS_V2_RESULT_IMAGE_FENCE_MISMATCH',
        'ANALYSIS_V2_SCHEDULER_OPERATION_FENCE_MISMATCH',
    ],
    ai_output_rejected: [
        'AI_GENERATION_RESPONSE_REJECTED_ERROR',
    ],
    budget_exhausted: [
        'ANALYSIS_V2_COLLECTION_BUDGET_ERROR',
        'ANALYSIS_V2_REVERSE_LIKE_BUDGET_EXCEEDED',
        'DEV_LIVE_BUDGET_EXCEEDED',
        'DEV_LIVE_BUDGET_UNAVAILABLE',
        'SCRAPING_BUDGET_ERROR',
        'VERTEX_AI_BUDGET_DAY_EXHAUSTED',
        'VERTEX_AI_BUDGET_ORDER_EXHAUSTED',
        'VERTEX_AI_BUDGET_RUN_EXHAUSTED',
    ],
    provider_billing_limit: [
        'AI_PROVIDER_BILLING_LIMIT_ERROR',
        'SCRAPING_PROVIDER_QUOTA_ERROR',
    ],
    provider_failed: [
        'AI_ANALYSIS_UNAVAILABLE',
        'AI_GENERATION_REQUEST_ERROR',
        'ANALYSIS_PROVIDER_RUN_ERROR',
        'ANALYSIS_V2_COLLECTION_PROVIDER_RUN_NOT_SUCCEEDED',
        'ANALYSIS_V2_PROVIDER_RUN_ERROR',
        'ANALYSIS_V2_REVERSE_LIKE_PROVIDER_RUN_NOT_SUCCEEDED',
        'SCRAPING_ERROR',
        'SCRAPING_INVOCATION_DEADLINE_ERROR',
        'SCRAPING_PAID_REQUEST_ERROR',
        'SCRAPING_PROVIDER_START_REJECTED_ERROR',
        'SCRAPING_RUN_CHECKPOINT_ERROR',
        'SCRAPING_TELEMETRY_ERROR',
        'SCRAPING_TIMEOUT_ERROR',
    ],
    provider_ambiguous: [
        'AI_AMBIGUOUS_GENERATION_ERROR',
        'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE',
        'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED',
        'SCRAPING_AMBIGUOUS_START_ERROR',
        'SCRAPING_PAID_REQUEST_AMBIGUOUS_ERROR',
    ],
    data_coverage: [
        'ANALYSIS_V2_ANALYZED_PROFILE_INCOMPLETE',
        'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE',
        'ANALYSIS_V2_PROFILE_MEDIA_STRUCTURAL_INCOMPLETE',
        'ANALYSIS_V2_RELATIONSHIP_INCOMPLETE',
        'ANALYSIS_V2_TARGET_POST_IDENTITY_INCOMPLETE',
        'ANALYSIS_V2_TARGET_POST_SNAPSHOT_INCOMPLETE',
        'CAROUSEL_COMPLETENESS_MISMATCH',
        'INTERACTION_COVERAGE_ERROR',
        'PARTNER_CONTACT_SHEET_ERROR',
        'SCRAPING_INCOMPLETE_ERROR',
        'SCRAPING_RELATIONSHIP_REPLACEMENT_MISMATCH',
    ],
    target_unavailable: [
        'ANALYSIS_V2_TARGET_PROFILE_UNAVAILABLE',
    ],
    policy_gate: [
        'ANALYSIS_V2_GIRLFRIEND_EXCLUSION_LEAK',
        'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE',
    ],
    config_auth: [
        'AI_ANALYSIS_CONFIG_ERROR',
        'AI_GENERATION_INTENT_CONFIG_ERROR',
        'ANALYSIS_V2_AUTHORIZED_TEST_POLICY_SLOT_MISMATCH',
        'ANALYSIS_V2_JOB_HANDLER_UNAVAILABLE',
        'ANALYSIS_V2_LEGACY_PROFILE_ROUTE_CONFIG_ERROR',
        'ANALYSIS_V2_MEDIA_ARTIFACT_CONFIG_ERROR',
        'ANALYSIS_V2_RESULT_IMAGE_CONFIG_ERROR',
        'ANALYSIS_V2_SCHEDULER_NOT_ENABLED',
        'ANALYSIS_V2_SOURCE_MEDIA_ARCHIVE_CONFIG_ERROR',
        'DEV_STANDARD_ARCHIVE_UNAVAILABLE',
        'SCRAPING_CONFIG_ERROR',
    ],
    contract_drift: [
        'ANALYSIS_V2_AI_ATTEMPT_CONFLICT',
        'ANALYSIS_V2_AI_ATTEMPT_VALIDATION_ERROR',
        'ANALYSIS_V2_AI_AUDIT_CONTEXT_INVALID',
        'ANALYSIS_V2_AI_RESULT_CONFLICT',
        'ANALYSIS_V2_AI_RESULT_VALIDATION_ERROR',
        'ANALYSIS_V2_AI_RUNTIME_INVALID_JSON',
        'ANALYSIS_V2_AI_SCORING_STAGE_CONFLICT',
        'ANALYSIS_V2_AI_SCORING_STAGE_VALIDATION_ERROR',
        'ANALYSIS_V2_AI_STAGE_POLICY_MISMATCH',
        'ANALYSIS_V2_AI_STAGE_POLICY_VALIDATION_ERROR',
        'ANALYSIS_V2_COLLECTION_CONTEXT_SNAPSHOT_DRIFT',
        'ANALYSIS_V2_COLLECTION_CONTEXT_VALIDATION_ERROR',
        'ANALYSIS_V2_COLLECTION_SCOPE_DRIFT',
        'ANALYSIS_V2_DAG_PLAN_INVALID',
        'ANALYSIS_V2_DAG_STATE_CONFLICT',
        'ANALYSIS_V2_DAG_STATE_VALIDATION_ERROR',
        'ANALYSIS_V2_EVIDENCE_CONFLICT',
        'ANALYSIS_V2_EVIDENCE_INVALID',
        'ANALYSIS_V2_EVIDENCE_NOT_ACTIVE',
        'ANALYSIS_V2_EVIDENCE_VALIDATION_ERROR',
        'ANALYSIS_V2_FINALIZE_CONFLICT',
        'ANALYSIS_V2_FINAL_SCORE_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_GENDER_RESOLUTION_EVIDENCE_DRIFT',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_DUPLICATE_ACCOUNT',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_EVIDENCE_DRIFT',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_MEDIA_LIMIT',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_POLICY_MISMATCH',
        'ANALYSIS_V2_JOB_DEFINITION_MISMATCH',
        'ANALYSIS_V2_JOB_INPUT_MISMATCH',
        'ANALYSIS_V2_LEGACY_POLICY_INVALID',
        'ANALYSIS_V2_MEDIA_ARTIFACT_CONFLICT',
        'ANALYSIS_V2_MEDIA_ARTIFACT_INVALID',
        'ANALYSIS_V2_MEDIA_ARTIFACT_VALIDATION_ERROR',
        'ANALYSIS_V2_MEDIA_PREPARATION_ATTEMPT_DRIFT',
        'ANALYSIS_V2_MEDIA_PREPARATION_COVERAGE_DRIFT',
        'ANALYSIS_V2_MEDIA_SELECTION_DRIFT',
        'ANALYSIS_V2_NARRATIVE_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_PARTNER_RECOVERY_IDENTITY_DRIFT',
        'ANALYSIS_V2_PARTNER_SAFETY_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_PRIVATE_BATCH_COUNT_DRIFT',
        'ANALYSIS_V2_PRIVATE_NAME_BATCH_IDENTITY_DRIFT',
        'ANALYSIS_V2_PRIVATE_NAME_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_PRIVATE_NAME_COUNT_DRIFT',
        'ANALYSIS_V2_PROFILE_AI_BATCH_DRIFT',
        'ANALYSIS_V2_PROFILE_AI_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_PROFILE_AI_ITEM_COUNT_DRIFT',
        'ANALYSIS_V2_PROFILE_AI_STAGE_COUNT_DRIFT',
        'ANALYSIS_V2_PROFILE_BATCH_IDENTITY_DRIFT',
        'ANALYSIS_V2_PROFILE_BATCH_MISMATCH',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_INVALID',
        'ANALYSIS_V2_PROFILE_CONSUMER_SCOPE_MISMATCH',
        'ANALYSIS_V2_PROFILE_FALLBACK_CONFLICT',
        'ANALYSIS_V2_PROFILE_FRESH_APIFY_CONFLICT',
        'ANALYSIS_V2_PROFILE_GENDER_PLAN_DRIFT',
        'ANALYSIS_V2_PROFILE_PRIMARY_CONFLICT',
        'ANALYSIS_V2_PROFILE_REPAIR_CONFLICT',
        'ANALYSIS_V2_PROFILE_REPLACEMENT_RUN_FORBIDDEN',
        'ANALYSIS_V2_PROGRESS_EVENT_CONFLICT',
        'ANALYSIS_V2_PROGRESS_REGRESSION',
        'ANALYSIS_V2_PROGRESS_VALIDATION_ERROR',
        'ANALYSIS_V2_PROVIDER_ADMISSION_CLAIM_CONFLICT',
        'ANALYSIS_V2_PROVIDER_ADMISSION_IDENTITY_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_PERSISTENCE_ERROR',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_INTENT_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_COST_IDENTITY_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_IDENTITY_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_RECONCILIATION_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_RUN_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_STATE_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_TERMINAL_CONFLICT',
        'ANALYSIS_V2_PROVIDER_RUN_VALIDATION_ERROR',
        'ANALYSIS_V2_RELATIONSHIP_FREEZE_CONFLICT',
        'ANALYSIS_V2_RELATIONSHIP_SIDE_CONFLICT',
        'ANALYSIS_V2_RESULT_CONFLICT',
        'ANALYSIS_V2_RESULT_IMAGE_CONFLICT',
        'ANALYSIS_V2_RESULT_IMAGE_INVALID',
        'ANALYSIS_V2_RESULT_VALIDATION_ERROR',
        'ANALYSIS_V2_REVERSE_LIKES_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_REVERSE_LIKE_EMPTY_SCOPE_DRIFT',
        'ANALYSIS_V2_REVERSE_LIKE_INVALID_POST_URL',
        'ANALYSIS_V2_REVERSE_LIKE_RESULT_LIMIT_EXCEEDED',
        'ANALYSIS_V2_REVERSE_LIKE_RESULT_SCOPE_DRIFT',
        'ANALYSIS_V2_REVERSE_LIKE_RESULT_SCOPE_MISMATCH',
        'ANALYSIS_V2_REVERSE_LIKE_SCOPE_MISMATCH',
        'ANALYSIS_V2_RUNTIME_DEPENDENCY_VALIDATION_ERROR',
        'ANALYSIS_V2_SCHEDULER_INVALID_POLICY',
        'ANALYSIS_V2_SCHEDULER_INVALID_TOPOLOGY',
        'ANALYSIS_V2_SCHEDULER_OPERATION_STAGE_DRIFT',
        'ANALYSIS_V2_SCHEDULER_OPERATION_VALIDATION_ERROR',
        'ANALYSIS_V2_SCREENING_CHECKPOINT_COUNT_DRIFT',
        'ANALYSIS_V2_SHORTLIST_HASH_DRIFT',
        'ANALYSIS_V2_SOURCE_MEDIA_ARCHIVE_CONFLICT',
        'ANALYSIS_V2_SOURCE_MEDIA_ARCHIVE_VALIDATION_ERROR',
        'ANALYSIS_V2_STAGE_CHECKPOINT_MISMATCH',
        'ANALYSIS_V2_STAGE_INVALID_CONCURRENCY',
        'ANALYSIS_V2_STAGE_INVALID_JSON',
        'ANALYSIS_V2_STAGE_INVALID_USERNAME',
        'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR',
        'ANALYSIS_V2_TARGET_EVIDENCE_CONFLICT',
        'INTERACTION_CANDIDATE_ERROR',
        'INTERACTION_POST_ERROR',
        'INVALID_CAROUSEL_METADATA',
        'PAID_STANDARD_0109_MEDIA_INPUT_PROOF_UNAVAILABLE',
        'PAID_STANDARD_0109_MEDIA_INPUT_SELECTION_DRIFT',
        'PROFILE_FETCH_OUTCOME_ERROR',
        'RESULT_IMAGE_CAPTURE_INVALID_INPUT',
        'RESULT_IMAGE_CAPTURE_PAGE_DRIFT',
        'RESULT_IMAGE_CAPTURE_SOURCE_DRIFT',
        'RESULT_IMAGE_REGISTRY_INVALID_INPUT',
        'RESULT_IMAGE_REGISTRY_INVALID_RESPONSE',
        'RESULT_IMAGE_REGISTRY_OPERATION_FAILED',
        'SCRAPING_SCHEMA_ERROR',
    ],
    internal_invariant: [
        'ANALYSIS_V2_AI_RESOLVER_CAPACITY_SKIPPED',
        'ANALYSIS_V2_BATCH_MISSING',
        'ANALYSIS_V2_BATCH_TOPOLOGY_MISSING',
        'ANALYSIS_V2_DAG_PLAN_ERROR',
        'ANALYSIS_V2_DAG_SCOPE_MISSING',
        'ANALYSIS_V2_FINAL_SCORE_DEPENDENCY_MISSING',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_RESULT_MISSING',
        'ANALYSIS_V2_GENDER_TRIAGE_MICROBATCH_SCHEDULER_REQUIRED',
        'ANALYSIS_V2_JOB_UNKNOWN',
        'ANALYSIS_V2_MEDIA_ARTIFACT_CLEANUP_INCOMPLETE',
        'ANALYSIS_V2_NARRATIVE_BUNDLE_MISSING',
        'ANALYSIS_V2_NARRATIVE_DEPENDENCY_MISSING',
        'ANALYSIS_V2_NARRATIVE_FEATURE_MISSING',
        'ANALYSIS_V2_PARTNER_FEATURE_MISSING',
        'ANALYSIS_V2_PRIVATE_NAME_OPERATION_MISSING',
        'ANALYSIS_V2_PRIVATE_NAME_RESULT_MISSING',
        'ANALYSIS_V2_PROFILE_AI_PRODUCER_MISSING',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_MISSING',
        'ANALYSIS_V2_PROFILE_PROGRESS_TOPOLOGY_MISSING',
        'ANALYSIS_V2_RELATIONSHIP_STAGING_MISSING',
        'ANALYSIS_V2_REVERSE_LIKE_OPERATION_MISSING',
        'ANALYSIS_V2_SCHEDULER_RECOVERY_HANDLER_MISSING',
        'ANALYSIS_V2_SCHEDULER_TERMINAL_HANDLER_MISSING',
        'ANALYSIS_V2_TERMINAL_FAILURE_CLEANUP_REQUIRED',
        'RISK_POLICY_ERROR',
        'V2_SCORING_ERROR',
    ],
    retry_exhausted: [
        'JOB_ATTEMPTS_EXHAUSTED',
    ],
};

/**
 * Codes recorded outside the v2 worker registry: the paid fulfillment row, the
 * worker route's task responses, the preflight worker and the Cloud Tasks
 * dispatcher. Placed by hand because suffix rules would misplace several.
 */
const OTHER_PIPELINE_CODE_CATEGORIES: Readonly<Partial<Record<AnalysisFailureCategory, readonly string[]>>> = {
    transient_infra: [
        'ANALYSIS_BETA_POOL_PERSISTENCE_ERROR',
        'ANALYSIS_V2_TASKS_DISPATCH_ERROR',
        'ANALYSIS_V2_TASKS_ENQUEUE_ERROR',
        'ANALYSIS_V2_TASKS_LOOKUP_ERROR',
        'ANALYSIS_V2_TASKS_UNAVAILABLE',
        'ANALYSIS_V2_WORKER_UNHANDLED_ERROR',
        'EARLYBIRD_FULFILLMENT_PERSISTENCE_ERROR',
        'PREFLIGHT_PERSISTENCE_ERROR',
        'PREFLIGHT_PROVIDER_RUN_PERSISTENCE_ERROR',
        'PREFLIGHT_TASKS_ENQUEUE_ERROR',
        'QUEUE_UNAVAILABLE',
        'TIMEOUT',
        'V2_PIPELINE_UNAVAILABLE',
    ],
    transient_provider: [
        'PROVIDER_ERROR',
        'PROVIDER_TEMPORARY_FAILURE',
    ],
    capacity_wait: [
        'ANALYSIS_BETA_POOL_CAPACITY_UNAVAILABLE',
        'RATE_LIMITED',
    ],
    dependency_wait: [
        'ANALYSIS_V2_FRESH_ADMISSION_LEASE_BUSY',
        'ANALYSIS_V2_PREFLIGHT_NOT_READY',
        'FRESH_ADMISSION_PROVIDER_RECOVERY',
        'JOB_DISPATCH_NOT_READY',
        'PROVIDER_RUN_ADOPTION_REQUIRED',
    ],
    stale_delivery: [
        'ANALYSIS_V2_JOB_FENCE_MISMATCH',
        'ANALYSIS_V2_REVENUE_SETTLEMENT_FENCE',
        'JOB_LEASE_BUSY',
        'LEASE_EXPIRED',
        'REQUEST_TERMINATED',
        'SCRAPING_QUEUED_START_CANCELLED',
    ],
    provider_failed: [
        'EARLYBIRD_FULFILLMENT_FAILED',
    ],
    target_unavailable: [
        'ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE',
        'ANALYSIS_V2_TARGET_MISMATCH',
        'ANALYSIS_V2_TARGET_NOT_FOUND',
        'ANALYSIS_V2_TARGET_PRIVATE',
        'TARGET_NOT_FOUND',
        'TARGET_PRIVATE',
        'TARGET_UNAVAILABLE',
    ],
    policy_gate: [
        'ADMISSION_FRESHNESS_EXPIRED',
        'ANALYSIS_V2_OVER_PLUS_CAPACITY',
        'ANALYSIS_V2_PLAN_NOT_ALLOWED',
        'ANALYSIS_V2_PREFLIGHT_EXPIRED',
        'EARLYBIRD_FULFILLMENT_OPERATOR_ADMISSION_REQUIRED',
        'EARLYBIRD_FULFILLMENT_PAYMENT_INVALID',
        'EXCLUSION_RULE_VIOLATION',
        'PAYMENT_STATE',
        'PLAN_CAPACITY_EXCEEDED',
        'PLAN_NOT_ALLOWED',
    ],
    config_auth: [
        'ANALYSIS_BETA_RUNTIME_CONFIG_INVALID',
        'ANALYSIS_V2_TASKS_CONFIG_ERROR',
        'DEV_LIVE_APPROVAL_REQUIRED',
        'EARLYBIRD_ORDER_CREDENTIAL_SLOT_BIND_FAILED',
        'PREFLIGHT_TASKS_CONFIG_ERROR',
        'UNAUTHORIZED',
        'WORKLOAD_ROLE_MISMATCH',
    ],
    contract_drift: [
        'ACTIVE_REQUEST_CONFLICT',
        'CONCIERGE_SNAPSHOT_CONFLICT_RECOVERY',
        'EARLYBIRD_FULFILLMENT_INPUT_INVALID',
        'EARLYBIRD_FULFILLMENT_SNAPSHOT_CONFLICT',
        'INVALID_REQUEST',
        'REQUEST_CONFLICT',
        'SNAPSHOT_CONFLICT',
    ],
    internal_invariant: [
        'ANALYSIS_V2_FRESH_ADMISSION_ERROR',
        'ANALYSIS_V2_PREFLIGHT_NOT_FOUND',
    ],
    retry_exhausted: [
        'ATTEMPT_EXHAUSTED',
        'PAID_PREFLIGHT_REBIND_EXHAUSTED',
        'REQUEST_IDEMPOTENCY_EXHAUSTED',
    ],
    unclassified: [
        // The worker's generic code: the thrown error carried no known code.
        'ANALYSIS_V2_JOB_HANDLER_FAILED',
        // The fulfillment's summary code; the failure ledger row holds the cause.
        'ANALYSIS_FAILED',
        'INTERNAL_ERROR',
        'UNKNOWN',
    ],
};

/** Apify start-rejection error types (`v2-provider-run-store.ts`), lower-case kebab. */
const APIFY_START_REJECTION_CATEGORIES: Readonly<Record<string, AnalysisFailureCategory>> = {
    'actor-disabled': 'config_auth',
    'actor-not-found': 'config_auth',
    'apify-plan-required-to-use-paid-actor': 'config_auth',
    'build-not-found': 'config_auth',
    'build-outdated': 'config_auth',
    'concurrent-runs-limit-exceeded': 'capacity_wait',
    'full-permission-actor-not-approved': 'config_auth',
    'insufficient-permissions': 'config_auth',
    'invalid-build': 'config_auth',
    'invalid-input': 'contract_drift',
    'invalid-token': 'config_auth',
    'max-total-charge-usd-below-minimum': 'budget_exhausted',
    'monthly-usage-limit-too-low': 'provider_billing_limit',
    'not-enough-usage-to-run-paid-actor': 'provider_billing_limit',
    'rate-limit-exceeded': 'capacity_wait',
    'record-not-found': 'config_auth',
    'schema-validation': 'contract_drift',
    'unknown-build-tag': 'config_auth',
    'usage-limit-exceeded': 'provider_billing_limit',
};

const EXPLICIT_CODE_CATEGORY: ReadonlyMap<string, AnalysisFailureCategory> = (() => {
    const map = new Map<string, AnalysisFailureCategory>();
    const place = (category: AnalysisFailureCategory, codes: readonly string[]) => {
        for (const code of codes) {
            const existing = map.get(code);
            if (existing && existing !== category) {
                throw new Error(`ANALYSIS_FAILURE_CATEGORY_CONFLICT: ${code}`);
            }
            map.set(code, category);
        }
    };
    for (const [category, codes] of Object.entries(WORKER_CODE_CATEGORIES)) {
        place(category as AnalysisFailureCategory, codes);
    }
    for (const [category, codes] of Object.entries(OTHER_PIPELINE_CODE_CATEGORIES)) {
        place(category as AnalysisFailureCategory, codes ?? []);
    }
    return map;
})();

/**
 * Suffix and token rules for codes no table lists, mostly the `RAISE EXCEPTION`
 * codes of live database functions. Ordered: the first match wins.
 */
const CODE_RULES: ReadonlyArray<readonly [RegExp, PlacedCategory]> = [
    [/(?:_FENCE_MISMATCH|_FENCE(?:_LOST|_FAILED)?|_FENCED|_LEASE_LOST|_LEASE_BUSY|_STALE(?:_[A-Z]+)?|_SUPERSEDED|_ALREADY_TERMINAL|_TERMINATED|_CANCELLED|_LOST)$/, 'stale_delivery'],
    [/(?:CAPACITY_PENDING|CAPACITY_UNAVAILABLE|RATE_LIMIT(?:ED|_ERROR|_EXCEEDED)?|_QUARANTINE_ACTIVE|_DEADLINE_TOO_SHORT|_BUSY)$/, 'capacity_wait'],
    [/_BILLING_LIMIT(?:_ERROR)?$|PAYMENT_REQUIRED|INSUFFICIENT_CREDITS?$/, 'provider_billing_limit'],
    [/BUDGET|QUOTA|USAGE_LIMIT|MAX_TOTAL_CHARGE|NOT_ENOUGH_USAGE|_EXCEEDS_[A-Z_]+$|_OVER_CAP$/, 'budget_exhausted'],
    [/AMBIGUOUS|REPLAY_BLOCKED|NOT_RETRYABLE/, 'provider_ambiguous'],
    [/(?:_CONFIG(?:_ERROR|_INVALID|URATION_INVALID)?|_UNAUTHORIZED|_FORBIDDEN|_PERMISSION_DENIED|_NOT_ENABLED|_DISABLED|_STOPPED|_HANDLER_UNAVAILABLE|_ROLE_MISMATCH)$/, 'config_auth'],
    [/_EXHAUSTED$/, 'retry_exhausted'],
    [/(?:_NOT_READY|_PENDING|_NOT_VISIBLE|_RETRYABLE_OUTCOME|_CLEANUP_REQUIRED|_RELEASE_REQUIRED|_RENEW_REQUIRED|_ALREADY_RESERVED|_IN_PROGRESS|_WAITING|_REQUEUED|_ACTIVE_PROVIDER)$/, 'dependency_wait'],
    [/(?:_PERSISTENCE_ERROR|_STATEMENT_TIMEOUT|_LOCK_TIMEOUT|_TRANSPORT_ERROR|_STORAGE_RETRY|_TRANSIENT(?:_ERROR)?|_DATABASE_ERROR|_RPC_ERROR)$/, 'transient_infra'],
    [/^ANALYSIS_V2_(?:TARGET|FRESH_PROFILE)_[A-Z_]*(?:UNAVAILABLE|NOT_FOUND|PRIVATE)$|^TARGET_(?:UNAVAILABLE|NOT_FOUND|PRIVATE)$/, 'target_unavailable'],
    [/(?:_INCOMPLETE|_COVERAGE_[A-Z_]+|_COMPLETENESS_[A-Z_]+|_EVIDENCE_INSUFFICIENT|_EMPTY)$/, 'data_coverage'],
    // Admission, payment and operator-recovery guards that refuse on purpose.
    [/(?:_PLAN_NOT_ALLOWED|_PAYMENT_STATE|_PAYMENT_INVALID|_EXCLUSION_[A-Z_]+|_GATE(?:_[A-Z_]+)?|_REFUND_REQUIRED|_HOLD_ACTIVE|_ON_HOLD|_NOT_ELIGIBLE|_INELIGIBLE|_MANUAL_REVIEW|_REJECTED|_REFUSED|_DENIED|_BLOCKED|_NOT_AUTHORIZED|_NOT_APPROVED|_NOT_APPLICABLE|_NOT_PUBLISHABLE|_NOT_EDITABLE|_REPLAY_ONLY|_PAIR_ONLY|_DIRECT_(?:REPLACEMENT_)?KEY|_MODEL_REPEAT|_NO_CAPACITY|_NOT_ACQUIRED|_REFUNDED|_RETIRED|_DAILY_CAP|_PROTECTED_PROFILE_BATCH|_EXISTING_ATTEMPT|_CREATED_RESERVATION|_UNRELATED_WORK|_NO_MODEL|_CONSUMED|_EXPIRED)$/, 'policy_gate'],
    [/^SCRAPING_|_PROVIDER_(?:RUN_)?NOT_SUCCEEDED$|_START_REJECTED(?:_ERROR)?$|_PROVIDER_ERROR$|_PROVIDER_FAILED$/, 'provider_failed'],
    [/^INVALID_|(?:_DRIFT|_MISMATCH|_CONFLICT|_INVALID(?:_[A-Z]+)*|_INVALIDATED|_VALIDATION_ERROR|_SCHEMA_ERROR|_INVALID_JSON|_REGRESSION|_LIMIT_EXCEEDED|_LIMIT|_NOT_ACTIVE|_DUPLICATE(?:_[A-Z]+)?|_IMMUTABLE|_ALREADY_[A-Z_]+|_OUT_OF_RANGE|_TOO_LARGE|_TOO_MANY[A-Z_]*|_TOO_LATE|_REQUIRED|_NOT_(?:VERIFIED|TERMINAL|COMPLETE|BUILDING|QUIESCENT|EXACT|FRESH|LATEST|VALID)|_UNPROVEN|_UNUSABLE|_UNMATCHED|_CONCURRENT_MODIFICATION|_ROLELESS|_LINEAGE|_NO_INFORMATION)$/, 'contract_drift'],
    [/(?:_MISSING|_NOT_FOUND|_UNKNOWN|_UNSUPPORTED|_CLEANUP_INCOMPLETE|_INVARIANT[A-Z_]*|_UNREACHABLE|_UNAVAILABLE|_CORRUPT|_UNHEALTHY|_UNSAFE_JOB|_FAILED)$/, 'internal_invariant'],
];

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export interface AnalysisFailureClassification extends AnalysisFailureCategoryDefinition {
    readonly code: string | null;
    readonly category: AnalysisFailureCategory;
    /** How the category was found: a hand-placed table entry, a suffix rule, or neither. */
    readonly source: 'explicit' | 'rule' | 'none';
}

function classification(
    code: string | null,
    category: AnalysisFailureCategory,
    source: AnalysisFailureClassification['source'],
): AnalysisFailureClassification {
    return Object.freeze({ code, category, source, ...ANALYSIS_FAILURE_CATEGORIES[category] });
}

/** Category of one stored code. Unknown, malformed or empty codes are `unclassified`. */
export function categorizeAnalysisFailureCode(code: unknown): AnalysisFailureClassification {
    const value = typeof code === 'string' ? code.trim() : '';
    const apify = Object.prototype.hasOwnProperty.call(APIFY_START_REJECTION_CATEGORIES, value)
        ? APIFY_START_REJECTION_CATEGORIES[value]
        : undefined;
    if (apify) return classification(value, apify, 'explicit');
    if (!CODE_PATTERN.test(value)) return classification(null, 'unclassified', 'none');
    const explicit = EXPLICIT_CODE_CATEGORY.get(value);
    if (explicit) return classification(value, explicit, 'explicit');
    for (const [pattern, category] of CODE_RULES) {
        if (pattern.test(value)) return classification(value, category, 'rule');
    }
    return classification(value, 'unclassified', 'none');
}

export function isAnalysisFailureCategory(value: unknown): value is AnalysisFailureCategory {
    return typeof value === 'string'
        && Object.prototype.hasOwnProperty.call(ANALYSIS_FAILURE_CATEGORIES, value);
}

/** The hand placement of worker-registry codes, for the registry consistency test. */
export function analysisV2WorkerCodeCategoryTable(): Readonly<Record<PlacedCategory, readonly string[]>> {
    return WORKER_CODE_CATEGORIES;
}

/** The cause of a stopped paid order as the console and the paid alert read it. */
export interface AnalysisFailureCauseCodes {
    /** The v2 failure receipt code of the order's current request: the root cause. */
    readonly failureErrorCode?: string | null;
    /** The fulfillment summary code, often only `ANALYSIS_FAILED`. */
    readonly fulfillmentErrorCode?: string | null;
}

/** Root code first: the receipt names the real cause, the fulfillment code only summarizes it. */
export function rootAnalysisFailureCode(cause: AnalysisFailureCauseCodes): string | null {
    return cause.failureErrorCode || cause.fulfillmentErrorCode || null;
}
