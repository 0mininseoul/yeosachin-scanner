import { cherryRpc } from './rpc';

export interface CherryMutualAccount { username: string; fullName: string | null; isPrivate: boolean }

/** One page per subscription. The same address shows the latest mutual list every time it is opened. */
export type CherryMutualReport =
    | { suspended: true; username: string }
    | {
        suspended: false; username: string; status: string; checkedAt: string | null; baselineAt: string | null;
        total: number; public: number; private: number; accounts: CherryMutualAccount[];
    };

/** Null when the subscription is not this member's. A reported account comes back as suspended, without a list. */
export function loadMutualReport(subscriptionId: string, userId: string): Promise<CherryMutualReport | null> {
    return cherryRpc<CherryMutualReport | null>('cherry_mutual_report', { p_subscription: subscriptionId, p_user: userId });
}

/** Null when the image is not this member's. */
export function loadMemberImage(eventId: string, index: number, userId: string): Promise<{ key: string | null; suspended: boolean } | null> {
    return cherryRpc('cherry_member_image', { p_event: eventId, p_index: index, p_user: userId });
}
