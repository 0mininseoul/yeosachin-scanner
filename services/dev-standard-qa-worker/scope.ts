import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export const project = 'gen-lang-client-0311522474';
export const number = '919163272964';
export const region = 'asia-northeast3';
export const dbOrigin = 'https://bgamojfpkxnnumfvkron.supabase.co';
export type QaRole = 'preflight' | 'paid';
export function service(role: QaRole) { return 'dev-standard-qa-' + role; }
export function origin(role: QaRole) { return 'https://' + service(role) + '-' + number + '.' + region + '.run.app'; }
export function taskPath(role: QaRole) { return role === 'paid' ? '/api/analysis/v2/worker' : '/api/analysis/preflight/worker'; }

type Timing = { calls: number; totalMs: number; maxMs: number; errors: number };
type Delivery = { wave: string; role: QaRole; slot: number; logicalKey: string; requestId?: string;
    preflightId?: string; timing?: Record<string, Timing> };
const delivery = new AsyncLocalStorage<Delivery>();
export function qaDelivery() {
    const active = delivery.getStore();
    if (!active) throw new Error('DEV_STANDARD_QA_DELIVERY_REQUIRED');
    return active;
}
export function recordQaTiming(component: string, elapsedMs: number, ok: boolean) {
    const timing = delivery.getStore()?.timing;
    if (!timing) return;
    const entry = timing[component] ??= { calls: 0, totalMs: 0, maxMs: 0, errors: 0 };
    const ms = Math.max(0, Math.round(elapsedMs));
    entry.calls++;
    entry.totalMs += ms;
    entry.maxMs = Math.max(entry.maxMs, ms);
    if (!ok) entry.errors++;
}
Reflect.set(globalThis, Symbol.for('dev-standard-qa-timing'), recordQaTiming);

export function runQaDelivery<T>(input: Omit<Delivery, 'logicalKey' | 'timing'> & { logicalStage: string;
    queueWaitMs?: number; retry?: boolean }, run: () => Promise<T>) {
    const logicalKey = createHash('sha256').update(JSON.stringify([input.wave, input.slot, input.role,
        input.requestId ?? input.preflightId, input.logicalStage])).digest('hex');
    const timing = process.env.DEV_STANDARD_QA_SINGLE_OWNER === 'true' ? {} : undefined;
    return delivery.run({ ...input, logicalKey, timing }, async () => {
        try {
            return await run();
        } finally {
            if (timing) console.log(JSON.stringify({ event: 'qa_delivery_timing', role: input.role,
                queueWaitMs: input.queueWaitMs, retry: input.retry, timing }));
        }
    });
}
export function isPaidWorkerService(env: Readonly<Record<string, string | undefined>>) {
    const active = delivery.getStore();
    return active?.role === 'paid' && active.wave === env.DEV_STANDARD_QA_WAVE && env.K_SERVICE === service('paid')
        && env.ANALYSIS_WORKLOAD_ROLE === active.role && env.GOOGLE_CLOUD_PROJECT === project;
}
