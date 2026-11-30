BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rea_source_failure_code_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rea_source_failure_code_check CHECK (
        source_failure_code IN (
            'SCRAPING_INCOMPLETE_ERROR', 'SCRAPING_PROVIDER_QUOTA_ERROR',
            'SCRAPING_PROVIDER_START_REJECTED_ERROR', 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR', 'JOB_ATTEMPTS_EXHAUSTED'
        ) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND ((rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation IN (6, 9) AND source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'))
        )
    );

COMMIT;
