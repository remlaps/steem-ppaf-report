/* ============================================================
 * steem.js — minimal Steem JSON-RPC client for the browser.
 *
 * The public Steem nodes are intermittent: they return HTTP 429/5xx,
 * empty or non-JSON bodies, application-level RPC errors, and — often —
 * a *null* `result` that is really a transient hiccup. Long scans issue
 * thousands of calls, so every request here retries with exponential
 * backoff and jitter, and a null result counts as a retryable failure
 * (unless the caller opts into `allowNull`).
 *
 * Exposes: window.SteemRPC = { call, mapLimit, sleep, NODE_URL }
 * ============================================================ */
(function (global) {
    'use strict';

    // api.steemit.com is the only well-known public Steem node that exposes the
    // `bridge` plugin (communities), `follow_api`, and `condenser_api` together.
    var NODE_URL = 'https://api.steemit.com';

    var RETRY_BASE_MS = 500;   // first retry delay
    var RETRY_MAX_MS = 8000;   // per-attempt delay cap

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    // Single JSON-RPC call with retry/backoff. Resolves with `result`, throws on
    // give-up. opts: { retries, allowNull }
    async function call(method, params, opts) {
        opts = opts || {};
        var retries = opts.retries != null ? opts.retries : 6;
        var payload = { jsonrpc: '2.0', method: method, params: params || [], id: 1 };
        var lastErr;

        for (var attempt = 0; attempt <= retries; attempt++) {
            try {
                var res = await fetch(NODE_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                if (!res.ok) throw new Error('HTTP ' + res.status);

                var data;
                try { data = await res.json(); }
                catch (e) { throw new Error('Invalid JSON for ' + method); }

                if (data && data.error) {
                    throw new Error(data.error.message || 'RPC error');
                }
                if (data && data.result == null && !opts.allowNull) {
                    // Intermittent null result — treat as transient and retry.
                    throw new Error('Null result for ' + method);
                }
                return data ? data.result : null;
            } catch (e) {
                lastErr = e;
                if (attempt === retries) break;
                var base = Math.min(RETRY_BASE_MS * Math.pow(2, attempt), RETRY_MAX_MS);
                // +/-30% jitter so concurrent retries don't re-hammer the node together.
                var delay = Math.round(base * (0.7 + Math.random() * 0.6));
                await sleep(delay);
            }
        }
        throw lastErr;
    }

    // Run `worker(item, index)` for every item with at most `limit` in flight.
    // Never rejects: a thrown worker produces `undefined` at that slot so one
    // bad block / account can't abort the whole scan. Calls onProgress(done,total).
    async function mapLimit(items, limit, worker, onProgress) {
        var results = new Array(items.length);
        var next = 0;
        var done = 0;

        async function run() {
            while (true) {
                var i = next++;                 // synchronous increment before await
                if (i >= items.length) return;
                try { results[i] = await worker(items[i], i); }
                catch (e) { results[i] = undefined; }
                done++;
                if (onProgress) onProgress(done, items.length);
            }
        }

        var runners = [];
        var n = Math.min(limit, items.length);
        for (var k = 0; k < n; k++) runners.push(run());
        await Promise.all(runners);
        return results;
    }

    global.SteemRPC = {
        call: call,
        mapLimit: mapLimit,
        sleep: sleep,
        NODE_URL: NODE_URL
    };
})(window);
