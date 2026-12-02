BEGIN;

CREATE FUNCTION public.load_analysis_v2_ai_preparation(
    p_request_id UUID,
    p_operation_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_checkpoint public.analysis_v2_ai_result_checkpoints%ROWTYPE;
    v_attempts JSONB;
BEGIN
    IF p_request_id IS NULL
       OR p_operation_key IS NULL
       OR NOT public.analysis_v2_valid_ai_operation_key(p_operation_key) THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_AI_RESULT_INVALID',
            ERRCODE = 'P0001';
    END IF;

    PERFORM 1
    FROM public.analysis_requests AS analysis_request
    WHERE analysis_request.id = p_request_id
      AND analysis_request.pipeline_version = 'v2';
    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_AI_RESULT_NOT_READY',
            ERRCODE = 'P0001';
    END IF;

    SELECT checkpoint.*
    INTO v_checkpoint
    FROM public.analysis_v2_ai_result_checkpoints AS checkpoint
    WHERE checkpoint.request_id = p_request_id
      AND checkpoint.operation_key = p_operation_key;
    IF FOUND THEN
        RETURN pg_catalog.jsonb_build_object(
            'checkpoint', public.analysis_v2_ai_result_checkpoint_json(v_checkpoint),
            'attempts', NULL
        );
    END IF;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(public.analysis_v2_ai_attempt_json(ai_attempt) ORDER BY ai_attempt.attempt),
        '[]'::JSONB
    )
    INTO v_attempts
    FROM public.analysis_v2_ai_attempts AS ai_attempt
    WHERE ai_attempt.request_id = p_request_id
      AND ai_attempt.operation_key = p_operation_key;

    RETURN pg_catalog.jsonb_build_object('checkpoint', NULL, 'attempts', v_attempts);
END;
$$;

REVOKE ALL ON FUNCTION public.load_analysis_v2_ai_preparation(UUID, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_ai_preparation(UUID, TEXT)
    TO service_role;

COMMIT;
