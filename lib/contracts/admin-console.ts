export const ADMIN_CONSOLE_PATH = '/admin0min';
export const LEGACY_ADMIN_CONSOLE_PATH = '/admin/analysis-audit';
export const NAMCHIN_ADMIN_CONSOLE_PATH = `${ADMIN_CONSOLE_PATH}?workspace=namchin`;

const CONSOLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isAdminConsoleId(value: string): boolean {
    return CONSOLE_ID.test(value);
}

export function adminOrderDetailPath(orderId: string): string {
    return isAdminConsoleId(orderId)
        ? `${ADMIN_CONSOLE_PATH}?${new URLSearchParams({ view: 'orders', orderId })}`
        : ADMIN_CONSOLE_PATH;
}

export function adminOrderSearchPath(requestId: string): string {
    return isAdminConsoleId(requestId)
        ? `${ADMIN_CONSOLE_PATH}?${new URLSearchParams({ view: 'orders', orderSearch: requestId })}`
        : ADMIN_CONSOLE_PATH;
}

export function adminOrderCustomerPath(orderId: string): string {
    return isAdminConsoleId(orderId)
        ? `${ADMIN_CONSOLE_PATH}?${new URLSearchParams({ view: 'users', tab: 'table', customerOrderId: orderId })}`
        : ADMIN_CONSOLE_PATH;
}

export function adminConsolePath(requestId?: string | string[]): string {
    return typeof requestId === 'string' && isAdminConsoleId(requestId)
        ? `${ADMIN_CONSOLE_PATH}?${new URLSearchParams({ requestId })}`
        : ADMIN_CONSOLE_PATH;
}

/** Retain only a supported workspace or detail target from an exact admin route. */
export function readAdminConsoleDestination(rawPath: string | null): string | null {
    if (!rawPath || rawPath.length > 2_048) return null;
    const pathname = rawPath.split(/[?#]/, 1)[0];
    if (pathname !== ADMIN_CONSOLE_PATH && pathname !== LEGACY_ADMIN_CONSOLE_PATH) return null;
    const url = new URL(rawPath, 'https://admin-console.invalid');
    const workspaces = url.searchParams.getAll('workspace');
    if (pathname === ADMIN_CONSOLE_PATH && workspaces.length === 1 && workspaces[0] === 'namchin') {
        return NAMCHIN_ADMIN_CONSOLE_PATH;
    }
    const customerOrderIds = url.searchParams.getAll('customerOrderId');
    if (pathname === ADMIN_CONSOLE_PATH && customerOrderIds.length === 1 && isAdminConsoleId(customerOrderIds[0]!)) {
        return adminOrderCustomerPath(customerOrderIds[0]!);
    }
    const orderIds = url.searchParams.getAll('orderId');
    if (pathname === ADMIN_CONSOLE_PATH && orderIds.length === 1 && isAdminConsoleId(orderIds[0]!)) {
        return adminOrderDetailPath(orderIds[0]!);
    }
    const requestIds = url.searchParams.getAll('requestId');
    if (requestIds.length === 1 && isAdminConsoleId(requestIds[0]!)) return adminConsolePath(requestIds[0]);
    const orderSearch = url.searchParams.getAll('orderSearch');
    return pathname === ADMIN_CONSOLE_PATH && orderSearch.length === 1
        ? adminOrderSearchPath(orderSearch[0]!) : ADMIN_CONSOLE_PATH;
}
