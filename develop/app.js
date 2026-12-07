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
    var PRESETS = [1, 2, 4, 8, 12];

    var rows = [];          // every row the engine has produced, in arrival order
    var DEFAULT_SORT_KEY = 'pricePerFeedTotal'; // default: highest payout-per-feed first
    var DEFAULT_SORT_DIR = -1;                  // 1 = ascending, -1 = descending
    var sortKey = DEFAULT_SORT_KEY;             // active sort column (matches th[data-sort])
    var sortDir = DEFAULT_SORT_DIR;             // active sort direction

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

    /* ---- Sorting ---------------------------------------------------------
     * Every column is sortable. Rules:
     *   - numeric columns start descending (biggest first), text/rank ascending;
     *   - empty values (rendered as an em dash) always sort last, in both directions;
     *   - ties fall back to the engine's payout rank so the order stays stable.
     */
    var NUMERIC_SORTS = {
        payoutTotal: true,
        payoutAuthor: true,
        payoutBeneficiaries: true,
        activeFeeds: true,
        pricePerFeedTotal: true,
        pricePerFeedAuthor: true
    };

    function numOrNull(v) {
        return (typeof v === 'number' && isFinite(v)) ? v : null;
    }

    // The value a row exposes to one sort column (null = "sort me last").
    function sortValue(row, key) {
        if (!row) return null;
        switch (key) {
            case 'rank': return numOrNull(row.rank);
            case 'post': return String(row.title == null ? '' : row.title).toLowerCase();
            case 'payoutTotal':
            case 'payoutAuthor':
            case 'payoutBeneficiaries':
            case 'activeFeeds':
            case 'pricePerFeedTotal':
            case 'pricePerFeedAuthor':
                return numOrNull(row[key]);
            default: return null;
        }
    }

    // Direction a column takes the first time it's clicked.
    function defaultSortDir(key) {
        return NUMERIC_SORTS[key] ? -1 : 1;
    }

    function rankOrder(a, b) {
        var ar = numOrNull(a && a.rank);
        var br = numOrNull(b && b.rank);
        if (ar == null && br == null) return 0;
        if (ar == null) return 1;
        if (br == null) return -1;
        return ar - br;
    }

    function compareRows(a, b, key, dir) {
        var av = sortValue(a, key);
        var bv = sortValue(b, key);
        var aEmpty = av == null || av === '';
        var bEmpty = bv == null || bv === '';
        if (aEmpty || bEmpty) {
            if (aEmpty && bEmpty) return rankOrder(a, b);
            return aEmpty ? 1 : -1;
        }
        if (av < bv) return -dir;
        if (av > bv) return dir;
        return rankOrder(a, b);
    }

    // Sorted copy of `list` — the caller's array is never mutated.
    function sortRows(list, key, dir) {
        var d = dir < 0 ? -1 : 1;
        return list.slice().sort(function (a, b) { return compareRows(a, b, key, d); });
    }

    // Reflect the active sort in the header (arrow glyph + aria-sort).
    function updateSortHeaders() {
        var heads = document.querySelectorAll('#results-table thead th[data-sort]');
        Array.prototype.forEach.call(heads, function (th) {
            var active = th.getAttribute('data-sort') === sortKey;
            var ind = th.querySelector('.sort-ind');
            th.setAttribute('aria-sort', active ? (sortDir > 0 ? 'ascending' : 'descending') : 'none');
            if (ind) ind.textContent = active ? (sortDir > 0 ? '▲' : '▼') : '↕';
        });
    }

    // Click a header: reverse if it's already the active column, else switch to it.
    function setSort(key) {
        if (!key) return;
        if (key === sortKey) {
            sortDir = -sortDir;
        } else {
            sortKey = key;
            sortDir = defaultSortDir(key);
        }
        updateSortHeaders();
        renderRows();
    }

    // Re-render the body in the current sort order. Rows arrive progressively, so
    // this runs again after every appended row (at most a couple of dozen times).
    function renderRows() {
        if (!els.tbody) return;
        var ordered = sortRows(rows, sortKey, sortDir);
        var html = '';
        for (var i = 0; i < ordered.length; i++) html += rowHtml(ordered[i]);
        els.tbody.innerHTML = html;
    }

    // Which window is currently chosen (preset button or custom input), in hours.
    function selectedHours() {
        var active = document.querySelector('.tf-btn.active');
        if (active && active.dataset.hours) return parseFloat(active.dataset.hours);
        var custom = parseFloat(els.custom.value);
        return isFinite(custom) && custom > 0 ? custom : null;
    }

    // How many posts to show (from the "posts" box; falls back to the engine default).
    function selectedTopN() {
        var n = els.topN ? parseInt(els.topN.value, 10) : NaN;
        if (!isFinite(n) || n < 1) n = (window.SteemReport && window.SteemReport.DEFAULT_TOPN) || 30;
        return n;
    }

    // Build one table row.
    function rowHtml(row) {
        var badges = '';
        if (row.isReply) {
            badges += '<span class="badge badge-reply" title="This payout was on a reply. Active feeds are measured from the thread\'s top-level post.">&#8627; reply · audience of @' + esc(row.rootAuthor) + '</span>';
        }
        if (row.community) {
            var subNote = '';
            if (row.communitySampled) {
                subNote = row.communityTotal != null
                    ? ' (' + fmtNum(row.communityListed) + ' of ' + fmtNum(row.communityTotal) + ' subscribers; node capped)'
                    : ' (subscriber list capped by node)';
            } else if (row.communityTotal != null) {
                subNote = ' (' + fmtNum(row.communityTotal) + ' subscribers)';
            }
            badges += '<span class="badge badge-community" title="Community ' + esc(row.community) + subNote + '">' + esc(row.community) + '</span>';
        }

        var feedNote = 'Active feeds = unique accounts (rep > 35, active in ' + els.activityDays + ' days) among author followers + community subscribers + followers of resteemers, plus the posting account itself.';
        feedNote += ' Candidates evaluated: ' + fmtNum(row.candidateCount) + '.';
        feedNote += ' Resteemers: ' + fmtNum(row.rebloggers) + (row.rebloggersCapped ? ' (capped)' : '') + '.';
        if (row.authorCapped) feedNote += ' Author follower list capped.';
        if (row.communitySampled) {
            feedNote += ' NOTE: the public node only exposes ' + fmtNum(row.communityListed) + ' of the community subscribers' + (row.communityTotal != null ? ' (' + fmtNum(row.communityTotal) + ' total)' : '') + ', so the subscriber component is capped.';
        }

        // Replies show the thread's root title in the title column.
        var titleText = row.isReply ? ('Reply to: ' + (row.rootTitle || '(untitled)')) : row.title;

        return '<tr>' +
            '<td class="col-rank">' + row.rank + '</td>' +
            '<td class="col-post">' +
                '<a class="post-title" href="' + esc(row.url) + '" target="_blank" rel="noopener">' + esc(titleText) + '</a>' +
                '<div class="post-meta">by <a href="https://steemit.com/@' + esc(row.author) + '" target="_blank" rel="noopener">@' + esc(row.author) + '</a>' +
                (badges ? ' ' + badges : '') + '</div>' +
            '</td>' +
            '<td class="num">' + fmtSbd(row.payoutTotal) + '</td>' +
            '<td class="num">' + fmtSbd(row.payoutAuthor) + '</td>' +
            '<td class="num">' + fmtSbd(row.payoutBeneficiaries) + '</td>' +
            '<td class="num feeds" title="' + esc(feedNote) + '">' + fmtNum(row.activeFeeds) +
                (row.communitySampled ? ' <span class="warn-dot" title="community subscriber list is capped by the public node">*</span>' : '') +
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
        rows.push(row);
        els.empty.style.display = 'none';
        els.table.style.display = '';
        if (els.hint) els.hint.style.display = '';
        if (els.heading) els.heading.style.display = '';
        renderRows();
    }

    function phaseLabel(phase) {
        switch (phase) {
            case 'init': return 'Connecting to Steem';
            case 'scan': return 'Scanning blocks for posts about to pay out';
            case 'content': return 'Loading post details + pending payouts';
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
        rows = [];
        els.tbody.innerHTML = '';
        els.table.style.display = 'none';
        if (els.hint) els.hint.style.display = 'none';
        if (els.heading) els.heading.style.display = 'none';
        els.empty.style.display = 'none';
        if (els.phase) els.phase.textContent = '';
        var topN = selectedTopN();
        if (els.headingCount) els.headingCount.textContent = topN;
        var excludeCurated = !!(els.excludeCurated && els.excludeCurated.checked);
        var includeVoter = els.includeVoter ? els.includeVoter.value : '';
        var excludeVoter = els.excludeVoter ? els.excludeVoter.value : '';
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

        window.SteemReport.run({ hours: hours, topN: topN, excludeCurated: excludeCurated, excludeVoter: excludeVoter, includeVoter: includeVoter }, ui).catch(function (e) { ui.onError(e); });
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
        els.hint = $('sort-hint');
        els.heading = $('results-heading');
        els.headingCount = $('heading-count');
        els.topN = $('top-count');
        els.excludeCurated = $('exclude-curated');
        els.includeVoter = $('include-voter');
        els.excludeVoter = $('exclude-voter');
        els.activityDays = (window.SteemReport && window.SteemReport.ACTIVITY_DAYS) || 60;

        var defaultTopN = (window.SteemReport && window.SteemReport.DEFAULT_TOPN) || 30;
        if (els.topN) els.topN.value = String(defaultTopN);
        if (els.headingCount) els.headingCount.textContent = defaultTopN;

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

        if (els.topN) {
            els.topN.addEventListener('input', function () {
                if (els.headingCount) els.headingCount.textContent = els.topN.value || defaultTopN;
            });
            els.topN.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') start();
            });
        }

        if (els.includeVoter) {
            els.includeVoter.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') start();
            });
        }

        if (els.excludeVoter) {
            els.excludeVoter.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') start();
            });
        }

        els.run.addEventListener('click', start);

        // Column headers: click (or Enter/Space) sorts, clicking again reverses.
        Array.prototype.forEach.call(
            document.querySelectorAll('#results-table thead th[data-sort]'),
            function (th) {
                var key = th.getAttribute('data-sort');
                th.addEventListener('click', function () { setSort(key); });
                th.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                        e.preventDefault();
                        setSort(key);
                    }
                });
            }
        );
        updateSortHeaders();

        var first = document.querySelector('.tf-btn[data-hours="1"]');
        if (first) first.classList.add('active');
    }

    // Exposed for the node-side checks in scripts/validate.js.
    window.SteemApp = { _test: { sortRows: sortRows, sortValue: sortValue, defaultSortDir: defaultSortDir, initialSort: { key: DEFAULT_SORT_KEY, dir: DEFAULT_SORT_DIR } } };

    document.addEventListener('DOMContentLoaded', init);
})();
