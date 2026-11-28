/** Cherry screens on the main domain. Dependency-free so the request proxy can use it. */
export function isCherryPath(path: string | null | undefined): boolean {
    return typeof path === 'string' && (path === '/cherry' || path.startsWith('/cherry/') || path.startsWith('/cherry?'));
}
