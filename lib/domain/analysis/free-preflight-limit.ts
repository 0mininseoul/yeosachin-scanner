export const FREE_PREFLIGHT_DAILY_LIMIT = 10;
export const FREE_PREFLIGHT_DAILY_LIMIT_CODE = 'PREFLIGHT_FREE_DAILY_CAP';

export class FreePreflightDailyLimitError extends Error {
    constructor() {
        super(FREE_PREFLIGHT_DAILY_LIMIT_CODE);
        this.name = 'FreePreflightDailyLimitError';
    }
}
