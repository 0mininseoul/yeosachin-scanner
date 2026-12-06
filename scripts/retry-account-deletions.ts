import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { supabaseAdmin } from '../lib/supabase/admin';
import {
    AccountDeletionError,
    deleteAccountPermanently,
} from '../lib/services/identity/account-deletion';

// Finishes account deletions that users already requested but that stopped part-way.
// A dry run is the default. Only --apply deletes anything, and deletion cannot be undone.
// Output never includes an account ID.

const MAX_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

const jobSchema = z.object({
    account_id: z.string().uuid(),
    state: z.enum(['requested', 'objects_purged', 'database_purged']),
    requested_at: z.string(),
});

export type PendingAccountDeletion = z.infer<typeof jobSchema>;

export interface AccountDeletionRetryOptions {
    apply: boolean;
    limit: number;
}

export interface AccountDeletionRetryDependencies {
    loadPendingJobs(limit: number): Promise<PendingAccountDeletion[]>;
    deleteAccount(accountId: string): Promise<void>;
    writeStdout(line: string): void;
    now?: () => Date;
}

export function parseAccountDeletionRetryArgs(args: readonly string[]): AccountDeletionRetryOptions {
    let apply = false;
    let limit = MAX_LIMIT;
    for (let index = 0; index < args.length; index += 1) {
        const option = args[index];
        if (option === '--apply') {
            apply = true;
        } else if (option === '--limit') {
            const value = Number(args[index + 1]);
            if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
                throw new Error(`--limit must be an integer from 1 to ${MAX_LIMIT}`);
            }
            limit = value;
            index += 1;
        } else {
            throw new Error(`unknown option: ${option}`);
        }
    }
    return { apply, limit };
}

function kst(iso: string): string {
    return new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

export async function runAccountDeletionRetry(
    options: AccountDeletionRetryOptions,
    dependencies: AccountDeletionRetryDependencies,
): Promise<{ pending: number; completed: number; failed: number }> {
    const now = (dependencies.now ?? (() => new Date()))();
    const jobs = await dependencies.loadPendingJobs(options.limit);
    dependencies.writeStdout(`${options.apply ? 'apply' : 'dry-run'}: ${jobs.length} unfinished deletion job(s)`);
    let completed = 0;
    let failed = 0;
    for (const [index, job] of jobs.entries()) {
        const ageDays = Math.floor((now.getTime() - new Date(job.requested_at).getTime()) / DAY_MS);
        const label = `#${index + 1} requested ${kst(job.requested_at)} KST (${ageDays}d) state=${job.state}`;
        if (!options.apply) {
            dependencies.writeStdout(label);
            continue;
        }
        try {
            await dependencies.deleteAccount(job.account_id);
            completed += 1;
            dependencies.writeStdout(`${label} -> completed`);
        } catch (error) {
            failed += 1;
            const code = error instanceof AccountDeletionError ? error.code : 'ACCOUNT_DELETION_FAILED';
            dependencies.writeStdout(`${label} -> failed ${code}`);
        }
    }
    return { pending: jobs.length, completed, failed };
}

async function loadPendingJobs(limit: number): Promise<PendingAccountDeletion[]> {
    const { data, error } = await supabaseAdmin
        .from('account_deletion_jobs')
        .select('account_id,state,requested_at')
        .neq('state', 'completed')
        .order('requested_at', { ascending: true })
        .limit(limit);
    if (error) throw new Error('ACCOUNT_DELETION_JOBS_UNAVAILABLE');
    return z.array(jobSchema).parse(data);
}

function isEntryPoint(): boolean {
    const entry = process.argv[1];
    return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isEntryPoint()) {
    const options = parseAccountDeletionRetryArgs(process.argv.slice(2));
    runAccountDeletionRetry(options, {
        loadPendingJobs,
        deleteAccount: accountId => deleteAccountPermanently(accountId),
        writeStdout: line => console.log(line),
    }).then(summary => {
        if (summary.failed > 0) process.exitCode = 1;
    }).catch(error => {
        console.error(error instanceof Error ? error.message : 'ACCOUNT_DELETION_RETRY_FAILED');
        process.exitCode = 1;
    });
}
