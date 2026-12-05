/* ============================================================
 * app.js — UI wiring for the Steem payout report.
 *
 * Reads the selected time window, runs window.SteemReport.run(), shows live
 * progress, and appends each result row as soon as it's computed.
 * ============================================================ */
(function () {
    'use strict';

    var els = {};
    var running = false;
    var PRESETS = [1, 4, 8, 12];

    function $(id) { return document.getElementById(id); }

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // Format an SBD (≈USD) value with adaptive precision.
    function fmtSbd(n) {
        if (n == null || !isFinite(n)) return '—';
        var v = Math.abs(n);
        var d = v >= 100 ? 2 : v >= 1 ? 3 : 4;
        return '$' + n.toFixed(d);
    }

    function fmtNum(n) {
        if (n == null || !isFinite(n)) return '—';
        return Math.round(n).toLocaleString();
    }

    // Which window is currently chosen (preset button or custom input), in hours.
    function selectedHours() {
        var active = document.querySelector('.tf-btn.active');
        if (active && active.dataset.hours) return parseFloat(active.dataset.hours);
        var custom = parseFloat(els.custom.value);
        return isFinite(custom) && custom > 0 ? custom : null;
    }

    // Build one table row.
    function rowHtml(row) {
        var badges = '';
        if (row.isReply) {
            badges += '<span class="badge badge-reply" title="This payout was on a reply. Active feeds are measured from the thread\'s top-level post.">&#8627; reply · audience of @' + esc(row.rootAuthor) + '</span>';
        }
        if (row.community) {
            var subNote = row.communityTotal != null
                ? ' (' + fmtNum(row.communitySampled) + ' of ' + fmtNum(row.communityTotal) + ' subscribers sampled)'
                : '';
            badges += '<span class="badge badge-community" title="Community ' + esc(row.community) + subNote + '">' + esc(row.community) + '</span>';
        }

        var feedNote = 'Active feeds = unique accounts (rep > 35, active in ' + els.activityDays + ' days) among author followers + community subscribers + followers of resteemers.';
        feedNote += ' Candidates evaluated: ' + fmtNum(row.candidateCount) + '.';
        feedNote += ' Resteemers: ' + fmtNum(row.rebloggers) + (row.rebloggersCapped ? ' (capped)' : '') + '.';
        if (row.authorCapped) feedNote += ' Author follower list capped.';
        if (row.communityTotal != null && row.communityTotal > row.communitySampled) {
            feedNote += ' NOTE: this community has ' + fmtNum(row.communityTotal) + ' subscribers but the public node only exposes ' + fmtNum(row.communitySampled) + ', so the subscriber component is a sample.';
        }

        return '<tr>' +
            '<td class="col-rank">' + row.rank + '</td>' +
            '<td class="col-post">' +
                '<a class="post-title" href="' + esc(row.url) + '" target="_blank" rel="noopener">' + esc(row.title) + '</a>' +
                '<div class="post-meta">by <a href="https://steemit.com/@' + esc(row.author) + '" target="_blank" rel="noopener">@' + esc(row.author) + '</a>' +
                (badges ? ' ' + badges : '') + '</div>' +
            '</td>' +
            '<td class="num">' + fmtSbd(row.payoutTotal) + '</td>' +
            '<td class="num">' + fmtSbd(row.payoutAuthor) + '</td>' +
            '<td class="num">' + fmtSbd(row.payoutBeneficiaries) + '</td>' +
            '<td class="num feeds" title="' + esc(feedNote) + '">' + fmtNum(row.activeFeeds) +
                (row.communityTotal != null && row.communityTotal > row.communitySampled ? ' <span class="warn-dot" title="community subscriber list is sampled">*</span>' : '') +
            '</td>' +
            '<td class="num price">' + fmtSbd(row.pricePerFeedTotal) + '<span class="per">/feed</span></td>' +
            '<td class="num price">' + fmtSbd(row.pricePerFeedAuthor) + '<span class="per">/feed</span></td>' +
        '</tr>';
    }

    function setProgress(pct, message) {
        if (!els.bar || !els.status) return;
        var p = Math.max(0, Math.min(1, pct || 0));
        els.bar.style.width = (p * 100).toFixed(1) + '%';
        els.status.textContent = message || '';
    }

    function appendRow(row) {
        if (!row) return;
        els.empty.style.display = 'none';
        els.table.style.display = '';
        els.tbody.insertAdjacentHTML('beforeend', rowHtml(row));
    }

    function phaseLabel(phase) {
        switch (phase) {
            case 'init': return 'Connecting to Steem';
            case 'scan': return 'Scanning blocks for payouts';
            case 'content': return 'Loading post details';
            case 'feeds': return 'Computing active feeds';
            default: return '';
        }
    }

    function start() {
        if (running) return;
        var hours = selectedHours();
        if (!hours) {
            setProgress(0, 'Please choose a time frame or enter custom hours.');
            return;
        }
        running = true;
        els.run.disabled = true;
        els.tbody.innerHTML = '';
        els.table.style.display = 'none';
        els.empty.style.display = 'none';
        if (els.phase) els.phase.textContent = '';
        setProgress(0, 'Starting…');

        var ui = {
            progress: function (phase, pct, msg) {
                setProgress(pct, msg);
                if (els.phase) els.phase.textContent = phaseLabel(phase);
            },
            onRow: appendRow,
            onDone: function (rows) {
                running = false;
                els.run.disabled = false;
                if (els.phase) els.phase.textContent = '';
                if (rows.length) {
                    setProgress(1, 'Done — top ' + rows.length + ' payouts computed.');
                } else {
                    setProgress(1, 'No posts paid out in that window.');
                    els.empty.style.display = '';
                    els.empty.textContent = 'No posts paid out in that window.';
                }
            },
            onError: function (err) {
                running = false;
                els.run.disabled = false;
                setProgress(0, 'Error: ' + (err && err.message ? err.message : err));
            }
        };

        window.SteemReport.run({ hours: hours, topN: 20 }, ui).catch(function (e) { ui.onError(e); });
    }

    function init() {
        els.run = $('run-btn');
        els.custom = $('custom-hours');
        els.bar = $('progress-bar');
        els.status = $('progress-status');
        els.phase = $('progress-phase');
        els.tbody = $('results-body');
        els.table = $('results-table');
        els.empty = $('results-empty');
        els.activityDays = (window.SteemReport && window.SteemReport.ACTIVITY_DAYS) || 60;

        document.querySelectorAll('.tf-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                document.querySelectorAll('.tf-btn').forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                els.custom.value = '';
            });
        });

        els.custom.addEventListener('input', function () {
            if (els.custom.value) {
                document.querySelectorAll('.tf-btn').forEach(function (b) { b.classList.remove('active'); });
            }
        });
        els.custom.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') start();
        });

        els.run.addEventListener('click', start);

        var first = document.querySelector('.tf-btn[data-hours="1"]');
        if (first) first.classList.add('active');
    }

    document.addEventListener('DOMContentLoaded', init);
})();
