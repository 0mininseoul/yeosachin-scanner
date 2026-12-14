-- 주문 감사 요약에 "프로필을 읽지 못해 판정하지 못한 공개 계정 수"(publicUnavailable)를 더한다.
-- 콘솔은 이 수만 성별 판정 단계의 누락으로 본다. 1차에서 모호해 최종 판정으로 넘어간 계정과
-- 성별 미확정(브랜드·반려동물 등)은 설계상 정상이라 누락이 아니다. 읽기 전용 집계만 바뀐다.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

DO $migration$
DECLARE
    v_signature CONSTANT TEXT := 'public.analysis_order_audit_summary_counts(uuid,integer)';
    v_before CONSTANT TEXT := $old$                  AND (candidate.final_gender_output IS NULL
                    OR candidate.final_gender_output NOT IN ('female', 'male'))
            )::INTEGER$old$;
    v_after CONSTANT TEXT := $new$                  AND (candidate.final_gender_output IS NULL
                    OR candidate.final_gender_output NOT IN ('female', 'male'))
            )::INTEGER,
            'publicUnavailable', COUNT(*) FILTER (
                WHERE NOT candidate.is_private AND candidate.nonpersonal_evidence IS NULL
                  AND (candidate.final_gender_output IS NULL
                    OR candidate.final_gender_output = 'unavailable')
            )::INTEGER$new$;
    v_definition TEXT;
BEGIN
    v_definition := pg_get_functiondef(v_signature::regprocedure);
    IF position('publicUnavailable' IN v_definition) > 0
       OR cardinality(string_to_array(v_definition, v_before)) <> 2 THEN
        RAISE EXCEPTION 'ORDER_AUDIT_PUBLIC_UNAVAILABLE_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(v_definition, v_before, v_after);
END;
$migration$;

COMMIT;
