import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const OWNER = '10000000-0000-4000-8000-000000000001';
const ORDER = '10000000-0000-4000-8000-000000000002';
const REQUEST = '10000000-0000-4000-8000-000000000003';
const TOKEN = '10000000-0000-4000-8000-000000000004';
const PREFLIGHT = '10000000-0000-4000-8000-000000000005';
const REFERENCE = 'ord.' + 'a'.repeat(32);

it.each([
    ['external', 10900], ['external', 0],
    ['operator', 10900], ['operator', 0],
] as const)('keeps the first signed %s checkout recipient through sending at %i won', async (trafficClass, paidAmount) => {
    const db = new PGlite();
    try {
        await db.exec(`
            CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
            CREATE SCHEMA auth;
            CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, deleted_at timestamptz, email_confirmed_at timestamptz);
            CREATE TABLE auth.identities(user_id uuid, provider text, identity_data jsonb);
            CREATE TABLE public.users(id uuid PRIMARY KEY, email text, account_class text, traffic_class text, lifecycle text);
            CREATE TABLE public.earlybird_orders(
                id uuid PRIMARY KEY, user_id uuid, status text, payment_id text, paid_at timestamptz,
                seller_reference_confirmed_at timestamptz, actual_amount_krw integer, expected_amount_krw integer,
                actual_groble_product_id text, expected_groble_product_id text, groble_seller_reference text,
                result_request_id uuid, target_instagram_id text, preflight_id uuid,
                plan_id text, disclosure_version text
            );
            CREATE TABLE public.earlybird_webhook_events(
                event_id text PRIMARY KEY, idempotency_key text, payment_id text, order_id uuid,
                event_type text, disposition text, amount_krw integer, product_id text
            );
            CREATE TABLE public.earlybird_payment_discord_outbox(order_id uuid PRIMARY KEY);
            CREATE FUNCTION public.enqueue_earlybird_payment_discord_outbox() RETURNS trigger LANGUAGE plpgsql AS $fn$
            BEGIN
                IF NEW.status = 'paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'paid') THEN
                    INSERT INTO public.earlybird_payment_discord_outbox VALUES (NEW.id) ON CONFLICT DO NOTHING;
                END IF;
                RETURN NEW;
            END; $fn$;
            CREATE TRIGGER automatic_payment_discord AFTER INSERT OR UPDATE OF status ON public.earlybird_orders
                FOR EACH ROW EXECUTE FUNCTION public.enqueue_earlybird_payment_discord_outbox();
            CREATE TABLE public.analysis_requests(
                id uuid PRIMARY KEY, user_id uuid, pipeline_version text, published boolean,
                status text, target_instagram_id text, completed_at timestamptz
            );
            CREATE TABLE public.earlybird_fulfillments(order_id uuid, request_id uuid, status text, completed_at timestamptz);
            CREATE TABLE public.analysis_v2_result_summaries(request_id uuid, target_instagram_id text);
            CREATE FUNCTION public.analysis_result_publication_authorized(uuid) RETURNS boolean LANGUAGE sql AS
                'SELECT published FROM public.analysis_requests WHERE id=$1';
            CREATE FUNCTION public.finalize_automatic_paid_analysis_v1(
                text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text
            ) RETURNS TABLE(disposition text,order_id uuid,status text,plan_sequence smallint)
            LANGUAGE plpgsql AS $fn$
            DECLARE matching uuid;
            BEGIN
                SELECT o.id INTO matching FROM public.earlybird_orders o WHERE o.groble_seller_reference=$13;
                IF EXISTS (SELECT FROM public.earlybird_webhook_events WHERE event_id=$1) THEN
                    RETURN QUERY SELECT 'duplicate_event'::text, matching, 'paid'::text,1::smallint;
                    RETURN;
                END IF;
                INSERT INTO public.earlybird_webhook_events VALUES($1,$2,$5,matching,$3,'accepted',$11,$10);
                RETURN QUERY SELECT 'accepted'::text, matching, 'paid'::text,1::smallint;
            END; $fn$;
        `);
        for (const name of [
            '20261126100001_add_paid_result_email_outbox.sql',
            '20261126100002_handoff_ready_signed_paid_fulfillment.sql',
            '20261126100003_complete_published_capacity_order.sql',
            '20261128104500_use_checkout_address_for_paid_result_email.sql',
        ]) {
            await db.exec(readFileSync(`supabase/migrations/${name}`, 'utf8'));
        }
        // This fixture installs the email-specific part of the v4 rollout.
        const v4Rollout = readFileSync('supabase/migrations/20261129162000_enable_automatic_paid_checkout_disclosure.sql', 'utf8');
        const emailPatches = [...v4Rollout.matchAll(/'public\.finalize_paid_analysis_with_result_email_v1\([^']+\)',\s*\$old\$([^]*?)\$old\$,\s*\$new\$([^]*?)\$new\$/g)];
        expect(emailPatches).toHaveLength(2);
        const emailRoutine = await db.query<{ body: string }>(`SELECT pg_get_functiondef(
            'public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)'::regprocedure) AS body`);
        let emailBody = emailRoutine.rows[0].body;
        for (const [, before, after] of emailPatches) {
            expect(emailBody).toContain(before);
            emailBody = emailBody.replace(before, after);
        }
        await db.exec(emailBody);
        await db.exec(readFileSync('supabase/migrations/20261130003500_allow_scoped_operator_paid_checkout_pilot.sql', 'utf8'));
        await db.exec(readFileSync('supabase/migrations/20261130004000_require_exact_operator_pilot_price.sql', 'utf8'));
        await db.exec(readFileSync('supabase/migrations/20261130010500_fulfill_confirmed_groble_coupon_orders.sql', 'utf8'));
        await db.exec(`
            INSERT INTO auth.users VALUES ('${OWNER}','login@example.test',NULL,now());
            INSERT INTO public.users VALUES ('${OWNER}','login@example.test','production','${trafficClass}','active');
            INSERT INTO public.earlybird_orders VALUES ('${ORDER}','${OWNER}','paid','fixture-payment',now(),now(),${paidAmount},10900,
                'fixture-plus','fixture-plus','${REFERENCE}','${REQUEST}','sample_target','${PREFLIGHT}','plus','earlybird-auto-email-v4',false);
            INSERT INTO public.analysis_requests VALUES ('${REQUEST}','${OWNER}','v2',false,'completed','sample_target',now());
            INSERT INTO public.earlybird_fulfillments VALUES ('${ORDER}','${REQUEST}','completed',now());
            INSERT INTO public.analysis_v2_result_summaries VALUES ('${REQUEST}','sample_target');
        `);
        const capture = (sealed: string, amount: number = paidAmount) => db.query(`SELECT disposition FROM public.finalize_paid_analysis_with_result_email_v1(
            'event','delivery','payment.completed',now(),'fixture-payment','checkout@example.test',NULL,NULL,NULL,
            'fixture-plus',$3,now(),$1,$2)`, [REFERENCE, sealed, amount]);
        const available = (user: string) => db.query('SELECT public.paid_result_email_available($1,$2) AS ok', [ORDER, user]);
        const claim = () => db.query('SELECT recipient, target FROM public.claim_paid_result_email($1)', [TOKEN]);
        const sendDeadline = () => db.query('SELECT public.paid_result_email_send_deadline_v1($1,$2) AS deadline', [ORDER, TOKEN]);
        const firstSealed = 'c'.repeat(260);
        expect((await db.query('SELECT count(*)::int AS count FROM public.earlybird_payment_discord_outbox')).rows)
            .toEqual([{ count: paidAmount > 0 ? 1 : 0 }]);
        expect((await available(OWNER)).rows).toEqual([{ ok: false }]);
        if (trafficClass === 'operator') {
            await db.query(`UPDATE public.paid_result_email_rollout
                SET operator_pilot_checkout_sha256=encode(sha256(convert_to($1,'UTF8')),'hex')`, [`${OWNER}:${TOKEN}`]);
            await expect(capture(firstSealed)).rejects.toThrow('PAID_RESULT_EMAIL_CAPTURE_UNAVAILABLE');
            expect((await available(OWNER)).rows).toEqual([{ ok: false }]);
            await db.query(`UPDATE public.paid_result_email_rollout
                SET operator_pilot_checkout_sha256=encode(sha256(convert_to($1,'UTF8')),'hex')`, [`${OWNER}:${PREFLIGHT}`]);
            await db.exec("UPDATE public.earlybird_orders SET actual_amount_krw=10000");
            await expect(capture(firstSealed, 10000)).rejects.toThrow('operator_paid_checkout_pilot_price');
            await db.query('UPDATE public.earlybird_orders SET actual_amount_krw=$1', [paidAmount]);
        }
        expect((await capture(firstSealed)).rows).toEqual([{ disposition: 'accepted' }]);
        if (trafficClass === 'operator') {
            expect((await db.query('SELECT operator_pilot_checkout_sha256 IS NULL AS consumed FROM public.paid_result_email_rollout')).rows)
                .toEqual([{ consumed: true }]);
            await db.query('UPDATE public.earlybird_orders SET preflight_id=$1', [TOKEN]);
        }
        expect((await capture('d'.repeat(60))).rows).toEqual([{ disposition: 'duplicate_event' }]);
        await db.exec(readFileSync(
            'supabase/migrations/20261205002000_retain_unfulfilled_paid_result_email_recipients.sql', 'utf8',
        ));
        expect((await db.query('SELECT NOT isfinite(expires_at) AS retained FROM public.paid_result_email_recipients')).rows)
            .toEqual([{ retained: true }]);
        expect((await db.query('SELECT public.purge_paid_result_email_recipients_v1() AS removed')).rows)
            .toEqual([{ removed: 0 }]);
        expect((await available(OWNER)).rows).toEqual([{ ok: true }]);
        expect((await available(TOKEN)).rows).toEqual([{ ok: false }]);
        await db.exec("UPDATE public.earlybird_orders SET status='completed'");
        expect((await claim()).rows).toEqual([]);
        await db.exec('UPDATE public.analysis_requests SET published=true');
        expect((await claim()).rows).toEqual([{ recipient: `${REFERENCE}:${firstSealed}`, target: 'sample_target' }]);
        expect((await claim()).rows).toEqual([]);
        expect((await sendDeadline()).rows).toEqual([{ deadline: expect.any(Date) }]);
        await db.exec("UPDATE public.earlybird_orders SET status='cancelled'");
        expect((await sendDeadline()).rows).toEqual([{ deadline: null }]);
        await db.exec("UPDATE public.earlybird_orders SET status='completed'");
        await db.exec('UPDATE public.paid_result_email_recipients SET expires_at=now()');
        expect((await sendDeadline()).rows).toEqual([{ deadline: null }]);
        await db.exec("UPDATE public.paid_result_email_recipients SET expires_at=now()+interval '1 hour'");
        expect((await db.query('SELECT public.finish_paid_result_email($1,$2,true) AS ok', [ORDER, TOKEN])).rows)
            .toEqual([{ ok: true }]);
        expect((await capture('e'.repeat(60))).rows).toEqual([{ disposition: 'duplicate_event' }]);
        expect((await available(OWNER)).rows).toEqual([{ ok: false }]);
        expect((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM public.paid_result_email_recipients')).rows)
            .toEqual([{ count: 0 }]);

        // A new capture gets the same event-based lifetime. A send that needs
        // review retains its address, while cancelling the order removes it.
        await db.exec(`INSERT INTO public.paid_result_email_recipients(order_id,sealed_recipient)
            VALUES ('${ORDER}','${firstSealed}'); UPDATE public.paid_result_email_outbox SET status='review',sent_at=NULL`);
        expect((await db.query('SELECT NOT isfinite(expires_at) AS retained FROM public.paid_result_email_recipients')).rows)
            .toEqual([{ retained: true }]);
        expect((await db.query('SELECT public.purge_paid_result_email_recipients_v1() AS removed')).rows)
            .toEqual([{ removed: 0 }]);
        await db.exec("UPDATE public.paid_result_email_outbox SET status='ineligible'");
        expect((await db.query('SELECT public.purge_paid_result_email_recipients_v1() AS removed')).rows)
            .toEqual([{ removed: 0 }]);
        await db.exec("UPDATE public.earlybird_orders SET status='cancelled'");
        expect((await db.query('SELECT public.purge_paid_result_email_recipients_v1() AS removed')).rows)
            .toEqual([{ removed: 1 }]);
    } finally {
        await db.close();
    }
});
