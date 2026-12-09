import { cherryRpc } from './rpc';

/** `avatar` is the stored picture's version (it changes with the picture), null until one is stored. */
export interface CherryMutualAccount { username: string; fullName: string | null; isPrivate: boolean; instagramId: string; avatar: string | null }

/** One page per subscription. The same address shows the latest mutual list every time it is opened. */
export type CherryMutualReport =
    | { suspended: true; username: string }
    | {
        suspended: false; username: string; fullName: string | null; instagramId: string; avatar: string | null;
        status: string; checkedAt: string | null; baselineAt: string | null;
        total: number; public: number; private: number; accounts: CherryMutualAccount[];
    };

/** Null when the subscription is not this member's. A reported account comes back as suspended, without a list. */
export function loadMutualReport(subscriptionId: string, userId: string): Promise<CherryMutualReport | null> {
    return cherryRpc<CherryMutualReport | null>('cherry_mutual_report', { p_subscription: subscriptionId, p_user: userId });
}

/** Null when the picture is not in this member's report. */
export function loadMemberAvatar(subscriptionId: string, instagramId: string, userId: string): Promise<{ key: string | null; suspended: boolean } | null> {
    return cherryRpc('cherry_member_avatar', { p_subscription: subscriptionId, p_instagram: instagramId, p_user: userId });
}

/** Null when the image is not this member's. */
export function loadMemberImage(eventId: string, index: number, userId: string): Promise<{ key: string | null; suspended: boolean } | null> {
    return cherryRpc('cherry_member_image', { p_event: eventId, p_index: index, p_user: userId });
}
