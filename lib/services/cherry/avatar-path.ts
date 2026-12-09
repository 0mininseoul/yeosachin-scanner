/** The address of a stored picture in the member's own mutual report. Dependency-free, so the browser list can use it. */
export function cherryAvatarPath(subscriptionId: string, instagramId: string, version: string): string {
    return `/api/cherry/avatars/${subscriptionId}/${instagramId}?v=${version}`;
}
