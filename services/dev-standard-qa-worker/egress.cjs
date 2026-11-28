// Preloaded by this QA-only image before any SDK caches the network primitives.
const net = require('node:net');
const { syncBuiltinESMExports } = require('node:module');
const allowed = new Set(['bgamojfpkxnnumfvkron.supabase.co', 'storage.googleapis.com',
    'cloudtasks.googleapis.com', 'www.googleapis.com', 'oauth2.googleapis.com', 'www.gstatic.com']);
const ownerKeyHost = 'dev.yeosachin.com';
if (process.env.CLOUD_RUN_JOB === 'dev-standard-six-dispatch-paid') allowed.add(ownerKeyHost);
const metadata = new Set(['metadata.google.internal', '169.254.169.254']);
const endpoint = process.env.ANALYSIS_V2_RESULT_IMAGE_R2_ENDPOINT || '';
if (/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(endpoint)) {
    const host = new URL(endpoint).hostname;
    allowed.add(host);
    allowed.add('gen-lang-client-0311522474-dev-live-results.' + host);
}
const denied = () => { throw new Error('DEV_STANDARD_QA_NETWORK_DENIED'); };
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const input = Array.isArray(args[0]) ? args[0] : args;
    const o = typeof input[0] === 'object' && input[0] !== null ? input[0] : { port: input[0], host: input[1] };
    const host = o.hostname || o.host;
    if (o.path || !(allowed.has(host) && Number(o.port) === 443 || metadata.has(host) && Number(o.port) === 80)) return denied();
    return originalConnect.apply(this, args);
};
const actualFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === ownerKeyHost) {
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (method !== 'GET' || headers.has('authorization') || headers.has('cookie') || headers.has('apikey')
            || !(url.pathname === '/login' || /^\/_next\/static\/[A-Za-z0-9_./~-]+\.js$/.test(url.pathname))) return denied();
    }
    if (url.href !== 'data:,standard-cloud-six-vertex' && (url.username || url.password ||
        !(url.protocol === 'https:' && !url.port && allowed.has(url.hostname) ||
          url.protocol === 'http:' && !url.port && metadata.has(url.hostname)))) return denied();
    if (process.env.DEV_STANDARD_QA_SINGLE_OWNER !== 'true' || url.hostname !== 'bgamojfpkxnnumfvkron.supabase.co'
        || !url.pathname.startsWith('/rest/v1/')) return actualFetch(input, init);
    const bucket = url.pathname.startsWith('/rest/v1/rpc/') ? 'db_rpc' : 'db_relation';
    const started = performance.now();
    const recordTiming = ok => {
        const record = globalThis[Symbol.for('dev-standard-qa-timing')];
        const elapsed = performance.now() - started;
        record?.(bucket, elapsed, ok);
        if (url.pathname === '/rest/v1/rpc/load_analysis_v2_ai_preparation') {
            record?.('db_ai_preparation', elapsed, ok);
        }
    };
    return actualFetch(input, init).then(response => {
        recordTiming(response.ok);
        return response;
    }, error => {
        recordTiming(false);
        throw error;
    });
};
syncBuiltinESMExports();
globalThis[Symbol.for('dev-standard-qa-egress')] = true;
