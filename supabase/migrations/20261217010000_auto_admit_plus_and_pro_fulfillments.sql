BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

-- The recovery sweep's fallback admission (auto_admit_eligible_earlybird_fulfillments)
-- still picked only Basic and Standard orders out of awaiting_operator. Plus was left
-- out while it was an operator-run plan (20261129150000), and the Pro migration left the
-- sweep alone because the Groble webhook and the signed-admission sweep admit every plan.
-- That stays true while paid_analysis_capacity_policy.max_active is set; if the limit is
-- ever cleared, paid orders get no capacity_queued_at and this sweep is their only
-- automatic retry. Admit Plus and Pro here too. Manual orders (earlybird-manual-email-v3)
-- stay excluded by the unchanged filter below it, and admit_earlybird_fulfillment
-- already handles all four plans.
DO $auto_admit_paid_plans$
DECLARE
    sweep CONSTANT regprocedure :=
        'public.auto_admit_eligible_earlybird_fulfillments(integer)'::regprocedure;
    old_filter CONSTANT text :=
        'AND earlybird_order.plan_id IN (''basic'', ''standard'')';
    new_filter CONSTANT text :=
        'AND earlybird_order.plan_id IN (''basic'', ''standard'', ''plus'', ''pro'')';
    definition text := pg_get_functiondef(sweep);
BEGIN
    IF cardinality(string_to_array(definition, old_filter)) <> 2
       OR strpos(definition, 'earlybird-manual-email-v3') = 0 THEN
        RAISE EXCEPTION 'AUTO_ADMIT_PLAN_FILTER_DRIFT';
    END IF;
    EXECUTE replace(definition, old_filter, new_filter);
END;
$auto_admit_paid_plans$;

COMMIT;
