-- Cherry: the lookup's "남친이 맞나요?" check (owner, 2026-12-13). The AI summary of a public account also rates how
-- likely the owner is a man (0-100); under 50 the start page asks the visitor to confirm before the result, and the
-- answer is kept so the console's ID 조회 list can show the question, the answer and the rating per ID.
-- male_probability sits beside the summary instead of inside it, so it outlives the summary's 7-day cleanup.
-- Additive only: older rows and lookups without a summary stay null. The worker and pages that use the columns ship
-- after this.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_target_checks
    add column if not exists male_probability smallint
        constraint cherry_target_checks_male_probability_range check (male_probability between 0 and 100),
    add column if not exists gender_answer text
        constraint cherry_target_checks_gender_answer_value check (gender_answer in ('confirmed', 'rejected')),
    add column if not exists gender_answered_at timestamptz;
