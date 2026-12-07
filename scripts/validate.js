/* Node validation for steem-ppaf-report.
 *
 * Loads steem.js + report.js + app.js (with `window`/`document` shims), then:
 *   1. checks the pure parse / reputation / activity helpers,
 *   2. checks the pending-payout + beneficiary math,
 *   3. checks the result-table sorting logic and that every header in index.html
 *      is wired to a real sort key, and
 *   4. runs a small LIVE check: scan a slice of a pre-payout block range for
 *      `comment` ops and confirm get_content exposes cashout_time + pending payout.
 *
 * Run:  node scripts/validate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Shim a browser-ish global for the three IIFE modules.
global.window = global;
// app.js only registers a DOMContentLoaded hook at load time, so a no-op is enough.
global.document = { addEventListener: function () {} };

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
load('app.js');

assert.ok(global.SteemRPC && typeof global.SteemRPC.call === 'function', 'SteemRPC loaded');
assert.ok(global.SteemReport && typeof global.SteemReport.run === 'function', 'SteemReport loaded');
assert.ok(global.SteemApp && typeof global.SteemApp._test.sortRows === 'function', 'SteemApp loaded');

const R = global.SteemRPC;
const T = global.SteemReport._test;
const S = global.SteemApp._test;
const LEAD_HOURS = global.SteemReport.PAYOUT_LEAD_HOURS;
assert.strictEqual(global.SteemReport.DEFAULT_TOPN, 30, 'default top-N is 30');

(async function main() {
    // (1) Pure helpers ------------------------------------------------------
    assert.deepStrictEqual(T.parseAsset('1.773 STEEM'), { amount: 1.773, symbol: 'STEEM' });
    assert.deepStrictEqual(T.parseAsset('0.000 SBD'), { amount: 0, symbol: 'SBD' });
    assert.strictEqual(T.parseAsset(null).amount, 0);
    console.log('ok  parseAsset');

    const rep = T.repFromRaw('658616203447207');
    assert.ok(rep > 76 && rep < 79, 'repFromRaw ~77, got ' + rep);
    assert.strictEqual(T.repFromRaw('0'), 25);
    console.log('ok  repFromRaw  (658616203447207 -> ' + rep.toFixed(2) + ')');

    // (1b) Pending payout + beneficiary split -------------------------------
    assert.strictEqual(LEAD_HOURS, 12, 'report leads payout by 12 hours');
    assert.strictEqual(T.beneficiaryShare({ beneficiaries: [{ account: 'a', weight: 1500 }, { account: 'b', weight: 1000 }] }), 0.25);
    assert.strictEqual(T.beneficiaryShare({}), 0);
    assert.strictEqual(T.beneficiaryShare({ beneficiaries: [{ weight: 20000 }] }), 1, 'weights clamp at 100%');

    T.conv.curationShare = 0.5; // Steem: percent_curation_rewards = 5000
    const split = T.pendingPayout({
        pending_payout_value: '10.000 SBD',
        beneficiaries: [{ account: 'a', weight: 1500 }, { account: 'b', weight: 1000 }]
    });
    assert.strictEqual(split.total, 10);
    assert.strictEqual(split.curators, 5);
    assert.ok(Math.abs(split.beneficiaries - 1.25) < 1e-9, 'beneficiaries = 25% of the 5.0 author gross');
    assert.ok(Math.abs(split.author - 3.75) < 1e-9, 'author net = 75% of the 5.0 author gross');
    assert.ok(Math.abs(split.total - (split.author + split.beneficiaries + split.curators)) < 1e-9,
        'total = author + beneficiaries + curators');
    assert.strictEqual(T.pendingPayout({}).total, 0, 'empty content -> 0');
    console.log('ok  pendingPayout  (10 total -> 5 curators, 1.25 beneficiaries, 3.75 author at a 50% curation share)');

    // (1c) SteemWorld SDS subscriber payload parsing ------------------------
    const subs = T.parseSubscriptions({ code: 0, result: { cols: { time: 0, subscriber: 1 }, rows: [[111, 'alice'], [222, 'bob'], [333, 'alice']] } });
    assert.strictEqual(subs.size, 2, 'de-duplicates subscriber names');
    assert.ok(subs.has('alice') && subs.has('bob'));
    assert.strictEqual(T.parseSubscriptions({}).size, 0, 'empty payload -> empty set');
    console.log('ok  parseSubscriptions  (rows -> unique names)');

    // (1d) Curator / booming vote filter -----------------------------------
    ['steemcurator01', 'steemcurator05', 'steemcurator09', 'booming01', 'booming02', 'booming03'].forEach(function (n) {
        assert.strictEqual(T.isCuratorVote(n), true, 'expected ' + n + ' to match');
    });
    ['steemcurator0', 'steemcurator10', 'steemcurator00', 'booming0', 'booming04', 'alice', ''].forEach(function (n) {
        assert.strictEqual(T.isCuratorVote(n), false, 'expected "' + n + '" NOT to match');
    });
    assert.strictEqual(T.isCuratorVote(null), false, 'null voter -> false');
    assert.strictEqual(T.hasCuratorVote({ active_votes: [{ voter: 'alice' }, { voter: 'steemcurator03' }] }), true, 'curator vote detected');
    assert.strictEqual(T.hasCuratorVote({ active_votes: [{ voter: 'alice' }, { voter: 'booming02' }] }), true, 'booming vote detected');
    assert.strictEqual(T.hasCuratorVote({ active_votes: [{ voter: 'alice' }, { voter: 'bob' }] }), false, 'no matching vote');
    assert.strictEqual(T.hasCuratorVote({}), false, 'missing active_votes -> false');
    assert.strictEqual(T.hasCuratorVote(null), false, 'null content -> false');
    console.log('ok  isCuratorVote/hasCuratorVote  (steemcurator01-09 + booming01-03, not others)');

    // (1e) Specific-voter INCLUDE filter + curator/booming EXCLUDE (one scan) --
    var exCur = [T.isCuratorVote];
    // No filters -> everything kept.
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }] }, [], ''), true, 'no filters -> keep');
    // Include-only: keep a post only when the account voted (case-insensitive, trimmed).
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }, { voter: 'bob' }] }, [], 'Bob'), true, 'include: matches (case-insensitive)');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }] }, [], 'bob'), false, 'include: voter absent -> drop');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bob' }] }, [], '  bob  '), true, 'include: trims the name');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bobby' }] }, [], 'bob'), false, 'include: no partial match');
    // Exclude-only: drop posts with a curator/booming vote.
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }, { voter: 'steemcurator03' }] }, exCur, ''), false, 'exclude: curator vote -> drop');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }] }, exCur, ''), true, 'exclude: no curator -> keep');
    // Combined: keep only if the required voter voted AND there is no curator/booming vote.
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bob' }, { voter: 'steemcurator05' }] }, exCur, 'bob'), false, 'combined: curator beats include');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bob' }, { voter: 'carol' }] }, exCur, 'bob'), true, 'combined: include satisfied, no curator -> keep');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'carol' }] }, exCur, 'bob'), false, 'combined: include not satisfied -> drop');
    // Exclude a specific voter (extra exclusion matcher, same single scan).
    assert.strictEqual(T.makeVoterMatcher('Spam')('spam'), true, 'exact voter matcher (case-insensitive)');
    assert.strictEqual(T.makeVoterMatcher('')('alice'), false, 'empty voter matcher never matches');
    var exSpam = [T.makeVoterMatcher('spam')];
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'spam' }, { voter: 'carol' }] }, exSpam, ''), false, 'exclude voter: voted by spam -> drop');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'carol' }] }, exSpam, ''), true, 'exclude voter: not voted by spam -> keep');
    // Include one voter while excluding another (and the curator filter) in one scan.
    var exCurSpam = [T.isCuratorVote, T.makeVoterMatcher('spam')];
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bob' }, { voter: 'spam' }] }, exCurSpam, 'bob'), false, 'include bob + exclude spam (spam voted) -> drop');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'bob' }, { voter: 'carol' }] }, exCurSpam, 'bob'), true, 'include bob + exclude spam (spam absent) -> keep');
    // Defensive: missing active_votes / null matchers.
    assert.strictEqual(T.keepByVotes({}, [], 'bob'), false, 'missing active_votes + include -> drop');
    assert.strictEqual(T.keepByVotes({}, [], ''), true, 'missing active_votes + no filters -> keep');
    assert.strictEqual(T.keepByVotes({ active_votes: [{ voter: 'alice' }] }, null, ''), true, 'null excludeMatchers tolerated');
    console.log('ok  keepByVotes  (single scan; curator + exclude voter, plus include voter)');
    // (1c) Result-table sorting (pure logic from app.js) --------------------
    const sample = [
        { rank: 1, title: 'Beta', payoutTotal: 10, payoutAuthor: 5, payoutBeneficiaries: 0, activeFeeds: 100, pricePerFeedTotal: 0.1, pricePerFeedAuthor: 0.05 },
        { rank: 2, title: 'alpha', payoutTotal: 30, payoutAuthor: 1, payoutBeneficiaries: 2, activeFeeds: 0, pricePerFeedTotal: null, pricePerFeedAuthor: null },
        { rank: 3, title: 'Gamma', payoutTotal: 20, payoutAuthor: 9, payoutBeneficiaries: 1, activeFeeds: 50, pricePerFeedTotal: 0.4, pricePerFeedAuthor: 0.18 }
    ];
    const ranks = function (list) { return list.map(function (r) { return r.rank; }); };

    assert.deepStrictEqual(ranks(S.sortRows(sample, 'rank', 1)), [1, 2, 3]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'rank', -1)), [3, 2, 1]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'payoutTotal', -1)), [2, 3, 1]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'payoutAuthor', 1)), [2, 1, 3]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'payoutBeneficiaries', -1)), [2, 3, 1]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'activeFeeds', 1)), [2, 3, 1]);

    // A missing price/feed (feeds = 0 -> the em dash) sorts last in BOTH directions.
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'pricePerFeedTotal', -1)), [3, 1, 2]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'pricePerFeedTotal', 1)), [1, 3, 2]);

    // Titles sort case-insensitively and the input array is left alone.
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'post', 1)), [2, 1, 3]);
    assert.deepStrictEqual(ranks(S.sortRows(sample, 'post', -1)), [3, 1, 2]);
    assert.deepStrictEqual(ranks(sample), [1, 2, 3], 'sortRows must not mutate its input');

    // First click: numbers descending, rank/text ascending.
    assert.strictEqual(S.defaultSortDir('payoutTotal'), -1);
    assert.strictEqual(S.defaultSortDir('pricePerFeedAuthor'), -1);
    assert.strictEqual(S.defaultSortDir('activeFeeds'), -1);
    assert.strictEqual(S.defaultSortDir('rank'), 1);
    assert.strictEqual(S.defaultSortDir('post'), 1);
    // Default (initial) sort: descending by total price per active feed.
    assert.strictEqual(S.initialSort.key, 'pricePerFeedTotal', 'default sort column is price/feed (total)');
    assert.strictEqual(S.initialSort.dir, -1, 'default sort direction is descending');
    console.log('ok  sortRows  (8 columns, empty values last, input not mutated)');

    // (1d) index.html wiring: every sortable header maps to a real sort key --
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const keys = (html.match(/data-sort="([^"]+)"/g) || []).map(function (m) { return m.slice(11, -1); });
    assert.strictEqual(keys.length, 8, 'expected 8 sortable columns, found ' + keys.length);
    assert.strictEqual(new Set(keys).size, 8, 'sort keys are unique');
    const fullRow = {
        rank: 1, title: 'x',
        payoutTotal: 1, payoutAuthor: 1, payoutBeneficiaries: 1,
        activeFeeds: 1, pricePerFeedTotal: 1, pricePerFeedAuthor: 1
    };
    keys.forEach(function (k) {
        assert.notStrictEqual(S.sortValue(fullRow, k), null,
            'header data-sort="' + k + '" is not handled by app.js');
    });
    console.log('ok  sortable headers  (' + keys.join(', ') + ')');

    // (2) LIVE: chain context + pre-payout discovery ------------------------
    const dgp = await R.call('condenser_api.get_dynamic_global_properties', []);
    T.conv.nowMs = Date.parse(dgp.time + 'Z');
    const head = parseInt(dgp.head_block_number, 10);
    console.log('ok  live DGP  (head ' + head + ', ' + dgp.time + ')');

    assert.strictEqual(T.isActive({ last_vote_time: dgp.time }), true, 'recent activity = active');
    assert.strictEqual(T.isActive({ last_vote_time: '2000-01-01T00:00:00' }), false, 'old activity = inactive');
    console.log('ok  isActive');

    // SteemWorld SDS: the CORS-open index the engine uses for the FULL subscriber list.
    try {
        const sds = await fetch('https://sds.steemworld.org/communities_api/getCommunitySubscriptions/hive-172186');
        const many = T.parseSubscriptions(await sds.json());
        if (many.size >= 250) console.log('ok  live SDS subscribers  (hive-172186 -> ' + many.size + ' subscribers)');
        else console.log('warn  live SDS subscribers  (only ' + many.size + ')');
    } catch (e) {
        console.log('warn  live SDS check skipped (' + e.message + ')');
    }

    // The payout window starts LEAD_HOURS from now, so its posts were created a week before.
    const HOUR = 3600000, WEEK = 7 * 86400000;
    const createdAt = T.conv.nowMs + LEAD_HOURS * HOUR - WEEK;
    const startBlock = head - Math.round((T.conv.nowMs - createdAt) / 3000);

    let comments = 0, samplePost = null;
    const blocks = [];
    for (let b = startBlock; b < startBlock + 600; b++) blocks.push(b);
    await R.mapLimit(blocks, 10, async function (bn) {
        const ops = await R.call('condenser_api.get_ops_in_block', [bn, false], { allowNull: true });
        if (!ops) return;
        for (const o of ops) {
            if (o && o.op && o.op[0] === 'comment' && o.op[1] && o.op[1].author) {
                comments++;
                if (!samplePost) samplePost = o.op[1];
            }
        }
    });
    console.log('ok  live pre-payout scan  (' + blocks.length + ' blocks near ' + startBlock + ': ' + comments + ' comment ops)');

    if (samplePost) {
        const c = await R.call('condenser_api.get_content', [samplePost.author, samplePost.permlink], { allowNull: true });
        assert.ok(c && c.author, 'get_content returned a post');
        assert.ok(typeof c.cashout_time === 'string' && c.cashout_time.length >= 19, 'cashout_time present');
        assert.ok(/(SBD|STEEM|VESTS)$/.test(c.pending_payout_value || ''), 'pending_payout_value present');
        const untilH = (Date.parse(c.cashout_time + 'Z') - T.conv.nowMs) / HOUR;
        console.log('ok  live get_content  (@' + c.author + '/' + c.permlink + ' cashout in ' + untilH.toFixed(1) + 'h, pending ' + c.pending_payout_value + ')');
    } else {
        console.log('ok  live get_content  (skipped: no comment in the sampled slice)');
    }

    console.log('\nALL CHECKS PASSED');
})().catch(function (e) {
    console.error('FAILED:', e && e.message ? e.message : e);
    process.exit(1);
});