/* End-to-end smoke run of the real engine on a small live window.
 * HOURS=1 TOPN=1 node scripts/e2e.js
 * Logs phase transitions + final rows; guarded by a 55s internal timeout so it
 * never outlives the shell command limit.
 */
'use strict';
const fs = require('fs');
const path = require('path');
global.window = global;
function load(rel) { (0, eval)(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')); }
load('steem.js');
load('report.js');

const HOURS = parseFloat(process.env.HOURS || '1');
const TOPN = parseInt(process.env.TOPN || '1', 10);

let lastPhase = '';
const rows = [];
const ui = {
    progress: function (phase, pct, msg) {
        if (phase !== lastPhase) {
            lastPhase = phase;
            console.log('[' + phase + '] ' + msg);
        }
    },
    onRow: function (r) {
        rows.push(r);
        console.log('ROW #' + r.rank + ' @' + r.author + ' "' + r.title + '" ' +
            'total=' + r.payoutTotal.toFixed(3) + ' author=' + r.payoutAuthor.toFixed(3) +
            ' benef=' + r.payoutBeneficiaries.toFixed(3) + ' feeds=' + r.activeFeeds +
            ' $/feed(total)=' + (r.pricePerFeedTotal == null ? 'n/a' : r.pricePerFeedTotal.toFixed(4)) +
            (r.isReply ? ' [reply->@' + r.rootAuthor + ']' : '') +
            (r.community ? ' [' + r.community + ' ' + r.communityListed + '/' + r.communityTotal + (r.communitySampled ? ' capped' : '') + ']' : ''));
    },
    onDone: function (r) { console.log('DONE ' + r.length + ' rows'); },
    onError: function (e) { console.log('ERR ' + e); }
};

const guard = setTimeout(function () {
    console.log('INTERNAL TIMEOUT (55s) — rows so far: ' + rows.length);
    process.exit(0);
}, 55000);

window.SteemReport.run({ hours: HOURS, topN: TOPN }, ui)
    .then(function (r) { clearTimeout(guard); console.log('COMPLETE ' + r.length + ' rows'); process.exit(0); })
    .catch(function (e) { clearTimeout(guard); console.error('FAIL ' + (e && e.stack || e)); process.exit(1); });
