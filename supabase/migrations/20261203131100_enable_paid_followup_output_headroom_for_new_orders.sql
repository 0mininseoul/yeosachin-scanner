BEGIN;
SET LOCAL lock_timeout = '5s';

-- Deploy the worker that reads the frozen order setting before applying this step.
ALTER TABLE public.earlybird_orders ALTER COLUMN followup_output_headroom SET DEFAULT true;

COMMIT;
