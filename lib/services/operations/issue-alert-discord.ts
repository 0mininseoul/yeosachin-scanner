import 'server-only';

// '[위여] 이슈 알림' thread. Result-feedback pings and payment issue alerts share
// this thread and its bot, configured by RESULT_FEEDBACK_DISCORD_*.
const DEFAULT_THREAD_ID = '1579140348037435492';
const DISCORD_TIMEOUT_MS = 10_000;

export interface IssueAlertDiscordConfig {
    botToken: string;
    threadId: string;
}

export type IssueAlertDiscordResult = { sent: true } | { sent: false; code: string };

export function issueAlertDiscordConfig(env: NodeJS.ProcessEnv): IssueAlertDiscordConfig | null {
    if (env.RESULT_FEEDBACK_DISCORD_ENABLED !== 'true') return null;
    const botToken = env.RESULT_FEEDBACK_DISCORD_BOT_TOKEN?.trim();
    const threadId = env.RESULT_FEEDBACK_DISCORD_THREAD_ID?.trim() || DEFAULT_THREAD_ID;
    if (!botToken || !/^\d{5,25}$/.test(threadId)) return null;
    return { botToken, threadId };
}

/**
 * Posts one message, at most once: it never retries and never throws. The failure
 * code carries no token, thread, response body or user data, so callers may log it.
 */
export async function postIssueAlertDiscord(
    config: IssueAlertDiscordConfig,
    body: unknown,
    fetcher: typeof fetch = fetch,
): Promise<IssueAlertDiscordResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCORD_TIMEOUT_MS);
    try {
        const response = await fetcher(
            `https://discord.com/api/v10/channels/${encodeURIComponent(config.threadId)}/messages`,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bot ${config.botToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            },
        );
        if (response.ok) return { sent: true };
        return { sent: false, code: response.status === 429 ? 'RATE_LIMITED' : `DISCORD_${response.status}` };
    } catch {
        return { sent: false, code: 'DISCORD_TIMEOUT_OR_NETWORK' };
    } finally {
        clearTimeout(timeout);
    }
}
