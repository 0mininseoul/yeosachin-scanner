-- The words of a Cherry notice as they went out (Alimtalk body, or the text an operator sent by hand), so the console
-- shows the real message instead of writing it again from today's data. Older rows stay null.

set local lock_timeout = '5s';

alter table public.cherry_notifications add column if not exists sent_text text;
