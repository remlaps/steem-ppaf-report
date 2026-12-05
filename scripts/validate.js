/* Node validation for steem-payout-report.
 *
 * Loads steem.js + report.js (with a `window` shim), then:
 *   1. checks the pure conversion/reputation helpers, and
 *   2. runs a small LIVE connectivity + block-scan check against api.steemit.com.
 *
 * Run:  node scripts/validate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Shim a browser-ish global for the two IIFE modules.
global.window = global;

if (typeof fetch !== 'function') {
    console.error('This test needs Node 18+ (global fetch).');
    process.exit(2);
}

function load(rel) {
    const code = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    // Indirect eval runs in global scope so the IIFEs attach to `window`.
    (0, eval)(code);
}

load('steem.js');
load('report.js');

assert.ok(global.SteemRPC && typeof global.SteemRPC.call === 'function', 'SteemRPC loaded');
assert.ok(global.SteemReport && typeof global.SteemReport.run === 'function', 'SteemReport loaded');

const R = global.SteemRPC;
const T = global.SteemReport._test;

(async function main() {
    // (1) Pure helpers ------------------------------------------------------
    assert.deepStrictEqual(T.parseAsset('1.773 STEEM'), { amount: 1.773, symbol: 'STEEM' });
    assert.deepStrictEqual(T.parseAsset('0.000 SBD'), { amount: 0, symbol: 'SBD' });
    assert.strictEqual(T.parseAsset(null).amount, 0);
    console.log('ok  parseAsset');

    // repFromRaw: 658616203447207 -> ~77.4 (matches follow_api scale)
    const rep = T.repFromRaw('658616203447207');
    assert.ok(rep > 76 && rep < 79, 'repFromRaw ~77, got ' + rep);
    assert.strictEqual(T.repFromRaw('0'), 25);
    console.log('ok  repFromRaw  (658616203447207 -> ' + rep.toFixed(2) + ')');

    // (2) Live connectivity + conversion factors ---------------------------
    const dgp = await R.call('condenser_api.get_dynamic_global_properties', []);
    const price = await R.call('condenser_api.get_current_median_history_price', []);
    T.conv.sbdPerSteem = parseFloat(price.base) / parseFloat(price.quote);
    T.conv.steemPerVest = parseFloat(dgp.total_vesting_fund_steem) / parseFloat(dgp.total_vesting_shares);
    T.conv.nowMs = Date.parse(dgp.time + 'Z');
    console.log('ok  live DGP + price  (head ' + dgp.head_block_number +
        ', sbdPerSteem ' + T.conv.sbdPerSteem.toFixed(5) +
        ', steemPerVest ' + T.conv.steemPerVest.toFixed(7) + ')');

    // rewardToSbd against a real author_reward shape (was ~5.01 SBD on-chain).
    const sbd = T.rewardToSbd({ sbd_payout: '0.000 SBD', steem_payout: '24.098 STEEM', vesting_payout: '38723.621303 VESTS' });
    assert.ok(sbd > 4.5 && sbd < 5.6, 'rewardToSbd ~5.0, got ' + sbd);
    console.log('ok  rewardToSbd  (sample author_reward -> ' + sbd.toFixed(3) + ' SBD)');

    // curationToSbd smoke (1997.404417 VESTS is a small curation reward)
    const cur = T.curationToSbd({ reward: '1997.404417 VESTS' });
    assert.ok(cur >= 0 && cur < 1, 'curationToSbd sane, got ' + cur);
    console.log('ok  curationToSbd (' + cur.toFixed(5) + ' SBD)');

    // isActive: a fresh account should be active, a far-past timestamp should not.
    assert.strictEqual(T.isActive({ last_vote_time: dgp.time }), true, 'recent activity = active');
    assert.strictEqual(T.isActive({ last_vote_time: '2000-01-01T00:00:00' }), false, 'old activity = inactive');
    console.log('ok  isActive');

    // (3) Live block scan: confirm payout ops are discoverable -------------
    const head = parseInt(dgp.head_block_number, 10);
    let authorRewards = 0, curationRewards = 0, scanned = 0;
    const blocks = [];
    for (let b = head - 150; b <= head; b++) blocks.push(b);
    await R.mapLimit(blocks, 10, async function (bn) {
        const ops = await R.call('condenser_api.get_ops_in_block', [bn, true], { allowNull: true });
        scanned++;
        if (!ops) return;
        for (const o of ops) {
            if (o && o.op && o.op[0] === 'author_reward') authorRewards++;
            else if (o && o.op && o.op[0] === 'curation_reward') curationRewards++;
        }
    });
    assert.ok(scanned === blocks.length, 'scanned all blocks');
    console.log('ok  live block scan  (' + blocks.length + ' blocks: ' +
        authorRewards + ' author_reward, ' + curationRewards + ' curation_reward)' +
        (authorRewards + curationRewards > 0 ? '' : '  [note: no payouts in this particular window]'));

    console.log('\nALL CHECKS PASSED');
})().catch(function (e) {
    console.error('FAILED:', e && e.message ? e.message : e);
    process.exit(1);
});
