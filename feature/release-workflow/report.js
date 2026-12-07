/* ============================================================
 * report.js — the Steem pre-payout report engine.
 *
 * Given a window of N hours, it reports the top posts that are ABOUT TO PAY OUT,
 * covering the span from PAYOUT_LEAD_HOURS (12) before payout to 12 + N hours
 * before payout, and computes, per post, a "price per active feed".
 *
 * PIPELINE
 *   1. Payout window = [now + 12h, now + 12h + N]. Steem cashes a post out ~7 days
 *      after it was created, so the posts that will pay out in that window were
 *      created one week earlier.
 *   2. Scan every block in that creation range with get_ops_in_block(block, false)
 *      and collect `comment` operations (top-level posts and replies).
 *   3. Pull get_content for each candidate and keep only the posts whose
 *      cashout_time actually falls inside the payout window (this also absorbs
 *      block-time drift), then rank them by pending (estimated) total payout.
 *      Optionally (options.excludeCurated / options.excludeVoter) drop any
 *      candidate that received a vote from steemcurator01..09, booming01..03,
 *      or a specific account, and (options.includeVoter) keep only candidates
 *      that received a vote from a specific account, before ranking.
 *   4. For each of the top N posts, compute its "active feeds" (see
 *      computeActiveFeeds) and emit a row. Reply posts use their thread's
 *      top-level (root) post for the active-feeds audience, while their payout
 *      columns stay their own.
 *
 * PAYOUT COLUMNS (pre-payout estimates, SBD = USD)
 *   total         = pending_payout_value            (author gross + curators)
 *   curators      = total * chain curation share (~50%: percent_curation_rewards)
 *   beneficiaries = author gross * beneficiary weight share
 *   author        = author gross - beneficiaries    (author's net)
 *
 * ACTIVE FEEDS (per root post) = |filtered union of|
 *     followers of the root author
 *     u subscribers of the root post's community (category = hive-####)
 *     u followers of every account that resteemed the root post
 *   where an account counts only if reputation > 35 AND it has been active
 *   (vote / post / comment / profile update) within the last 60 days.
 *
 * Exposes: window.SteemReport.run(options, ui)
 * ============================================================ */
(function (global) {
    'use strict';

    var RPC = global.SteemRPC;

    var BLOCK_TIME_SEC = 3;
    var CASHOUT_WEEK_MS = 7 * 86400000;  // Steem cashout window: created + 7 days
    var PAYOUT_LEAD_HOURS = 12;          // report on posts this far ahead of payout
    var DEFAULT_TOPN = 30;              // default number of posts to report (app.js reads this)
    var SCAN_PAD_BLOCKS = 30;            // +/- block margin before the precise cashout filter
    var MS_PER_BLOCK = BLOCK_TIME_SEC * 1000; // 3s blocks expressed in ms
    var SUB_BASE = 'https://sds.steemworld.org/communities_api/getCommunitySubscriptions/';
    var ACTIVITY_DAYS = 60;
    var REP_THRESHOLD = 35;
    var REP_PREFILTER = 30;      // follow_api rep below this is dropped before get_accounts
    var FOLLOWER_PAGE = 1000;    // follow_api max page size
    var MAX_FOLLOWER_PAGES = 10; // up to ~10k followers per account
    var MAX_REBLOGGERS = 25;     // resteemers processed per post
    var ACCOUNT_BATCH = 500;     // get_accounts batch size
    var SCAN_CONCURRENCY = 12;
    var WORK_CONCURRENCY = 8;

    // ---- Caches (persist for the page session to avoid recomputation) ----
    var followerCache = new Map();  // account -> Promise<{reps:Map, capped:bool}>
    var subsCache = new Map();      // community -> Promise<{names:Set, total:int|null}>
    var acctCache = new Map();      // name -> {reputation:Number, active:bool} | null

    // Resolved at the start of each run. Only "now" is needed here: pending payout
    // values already come back from the node denominated in SBD.
    var conv = { nowMs: 0, curationShare: 0.5 }; // curation share of a payout (~50% on Steem)
    // ---------------------------------------------------------------- utils
    // Parse a Steem amount string ("1.773 STEEM", "0.000 SBD", "2850.6 VESTS").
    function parseAsset(s) {
        if (s == null) return { amount: 0, symbol: '' };
        var str = String(s).trim();
        var m = str.match(/^(-?[\d.]+)\s*([A-Z]+)$/);
        if (!m) return { amount: parseFloat(str) || 0, symbol: '' };
        return { amount: parseFloat(m[1]) || 0, symbol: m[2] };
    }

    // Steem display reputation from the raw integer, e.g. 658616203447207 -> ~77.4
    function repFromRaw(raw) {
        var x = parseFloat(raw);
        if (!x || Math.abs(x) < 1) return 25;
        var v = (Math.log10(Math.abs(x)) - 9) * 9 + 25;
        if (v < 0) v = 0;
        return x < 0 ? -v : v;
    }

    function parseTimeMs(t) {
        if (!t) return NaN;
        // get_accounts / get_content / get_dynamic_global_properties return
        // "YYYY-MM-DDTHH:MM:SS" (UTC).
        return Date.parse(t.length <= 19 ? t + 'Z' : t);
    }

    // "Active" = voted, posted/commented, or updated the profile within 60 days.
    function isActive(acct) {
        var cutoff = conv.nowMs - ACTIVITY_DAYS * 86400000;
        var fields = ['last_vote_time', 'last_post', 'last_root_post', 'last_account_update'];
        for (var i = 0; i < fields.length; i++) {
            var ms = parseTimeMs(acct[fields[i]]);
            if (!isNaN(ms) && ms >= cutoff) return true;
        }
        return false;
    }

    function isCommunityCategory(cat) {
        return /^hive-\d+$/.test(cat || '');
    }

    // Accounts whose votes can be auto-excluded: the Steem curators
    // (steemcurator01..09) and the booming support accounts (booming01..03).
    // Matched case-insensitively against an active_votes[].voter.
    var CURATOR_VOTE_RE = /^(steemcurator0[1-9]|booming0[1-3])$/;

    function isCuratorVote(voter) {
        return CURATOR_VOTE_RE.test(String(voter == null ? '' : voter).toLowerCase());
    }

    // Normalise an account name for case-insensitive comparison.
    function normVoter(name) {
        return String(name == null ? '' : name).trim().toLowerCase();
    }

    // Exact-account matcher used by the optional "exclude voter" field.
    // Returns a (voter) => bool predicate; an empty/blank name never matches.
    function makeVoterMatcher(name) {
        var n = normVoter(name);
        return function (voter) {
            return n !== '' && normVoter(voter) === n;
        };
    }

    // Single pass over content.active_votes that applies BOTH optional vote filters:
    //   - excludeMatchers: predicates where a match DROPS the post (curator/booming);
    //   - includeVoter: a normalised account name; when set, the post is KEPT only if
    //     that account appears among its votes ('' = no requirement).
    // Returns true to keep the post, false to drop it. A post's votes are scanned
    // once, however many filters are active.
    function keepByVotes(content, excludeMatchers, includeVoter) {
        excludeMatchers = excludeMatchers || [];
        var inc = normVoter(includeVoter);
        var requireInclude = inc !== '';
        var foundInclude = !requireInclude;
        var votes = (content && content.active_votes) || [];
        for (var i = 0; i < votes.length; i++) {
            var voter = votes[i] && votes[i].voter;
            // Exclusion (curator/booming): drop immediately on a match.
            for (var j = 0; j < excludeMatchers.length; j++) {
                if (excludeMatchers[j](voter)) return false;
            }
            if (requireInclude && !foundInclude && normVoter(voter) === inc) foundInclude = true;
        }
        return foundInclude;
    }

    // Kept for the existing checks: does the content carry a curator/booming vote?
    function hasCuratorVote(content) {
        return !keepByVotes(content, [isCuratorVote], '');
    }

    // Beneficiary weights are in 1/100 of a percent (10000 = 100%).
    function beneficiaryShare(content) {
        var list = (content && content.beneficiaries) || [];
        var sum = 0;
        for (var i = 0; i < list.length; i++) {
            var w = parseFloat(list[i] && list[i].weight);
            if (isFinite(w) && w > 0) sum += w;
        }
        if (!isFinite(sum) || sum < 0) sum = 0;
        if (sum > 10000) sum = 10000;
        return sum / 10000;
    }

    // Pending (pre-payout) estimate in SBD. The node reports pending_payout_value as
    // the TOTAL (author + curators) and leaves curator_payout_value at 0 until cashout,
    // so the total is split using the chain's curation share (conv.curationShare, taken
    // from get_reward_fund.percent_curation_rewards) and beneficiaries are carved out of
    // the author's gross.
    function pendingPayout(content) {
        var total = parseAsset(content && content.pending_payout_value).amount;
        if (!(total > 0)) total = 0;
        var share = conv.curationShare;
        if (!(share >= 0 && share <= 1)) share = 0.5;
        var curators = total * share;
        var authorGross = total - curators;
        var beneficiaries = authorGross * beneficiaryShare(content);
        return {
            total: total,
            curators: curators,
            beneficiaries: beneficiaries,
            author: authorGross - beneficiaries
        };
    }
    // ------------------------------------------------------------ data pulls
    // Followers of an account (paginated). Returns Map<name, displayRep> and a
    // `capped` flag. Cached per account.
    function getFollowers(account) {
        if (followerCache.has(account)) return followerCache.get(account);
        var promise = (async function () {
            var reps = new Map();
            var last = '';
            var pages = 0;
            while (pages < MAX_FOLLOWER_PAGES) {
                var page = await RPC.call('follow_api.get_followers',
                    [account, last, 'blog', FOLLOWER_PAGE], { allowNull: true });
                if (!page || page.length === 0) break;
                for (var i = 0; i < page.length; i++) {
                    var f = page[i];
                    if (f && f.follower && !reps.has(f.follower)) {
                        reps.set(f.follower, f.reputation || 0);
                    }
                }
                pages++;
                if (page.length < FOLLOWER_PAGE) break;
                var newLast = page[page.length - 1].follower;
                if (!newLast || newLast === last) break;
                last = newLast;
            }
            return { reps: reps, capped: pages >= MAX_FOLLOWER_PAGES };
        })();
        followerCache.set(account, promise);
        return promise;
    }

    // Parse a SteemWorld communities_api/getCommunitySubscriptions payload:
    //   { code: 0, result: { cols: { time: 0, subscriber: 1 }, rows: [[ts, "name"], ...] } }
    function parseSubscriptions(data) {
        var names = new Set();
        var result = data && data.result;
        var cols = (result && result.cols) || {};
        var rows = (result && result.rows) || [];
        var idx = (cols.subscriber != null) ? cols.subscriber : 1;
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            var name = row && row[idx];
            if (name) names.add(name);
        }
        return names;
    }

    // Full subscriber list from SteemWorld's SDS index (CORS-open, COMPLETE list).
    // The public node only exposes the newest ~250, so this is the primary source.
    // Throws on failure so the caller can fall back to the capped node API.
    async function fetchSubscribersFull(community) {
        var url = SUB_BASE + encodeURIComponent(community);
        var lastErr;
        for (var attempt = 0; attempt <= 3; attempt++) {
            if (attempt > 0) await RPC.sleep(300 * attempt);
            try {
                var res = await fetch(url);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                var data = await res.json();
                if (!data || data.code !== 0) throw new Error('SDS error ' + (data && data.code));
                var names = parseSubscriptions(data);
                if (names.size === 0) throw new Error('empty subscriber list');
                return names;
            } catch (e) {
                lastErr = e;
            }
        }
        throw lastErr || new Error('subscriber fetch failed');
    }

    // Subscribers of a community. Prefer SteemWorld's SDS index (full list); the
    // public node's bridge.list_subscribers returns only the newest ~250 with no
    // pagination, so it is a fallback flagged `sampled` when used.
    function getSubscribers(community) {
        if (subsCache.has(community)) return subsCache.get(community);
        var promise = (async function () {
            // 1. Full list from SteemWorld SDS.
            try {
                var full = await fetchSubscribersFull(community);
                return { names: full, total: full.size, sampled: false };
            } catch (e) { /* fall through to the capped node API */ }

            // 2. Fallback: public node bridge (capped ~250, newest first).
            var total = null;
            try {
                var com = await RPC.call('bridge.get_community', [community, ''], { allowNull: true, retries: 4 });
                if (com && typeof com.subscribers === 'number') total = com.subscribers;
            } catch (e) { /* ignore */ }

            var names = new Set();
            for (var attempt = 0; attempt < 3 && names.size === 0; attempt++) {
                if (attempt > 0) await RPC.sleep(400 * attempt);
                try {
                    var list = await RPC.call('bridge.list_subscribers', [community], { allowNull: true, retries: 4 });
                    if (list && list.length) {
                        for (var i = 0; i < list.length; i++) {
                            var item = list[i];
                            var v = Array.isArray(item) ? item : (item && item.value);
                            if (v && v[0]) names.add(v[0]);
                        }
                    }
                } catch (e) { /* keep trying */ }
            }
            return { names: names, total: total, sampled: true };
        })();
        subsCache.set(community, promise);
        return promise;
    }

    // Resolve reputation + activity for a list of account names via batched
    // get_accounts, filling acctCache. Only names not already cached are fetched.
    async function ensureAccounts(names, onProgress) {
        var missing = [];
        for (var i = 0; i < names.length; i++) {
            if (!acctCache.has(names[i])) missing.push(names[i]);
        }
        if (missing.length === 0) return;

        var batches = [];
        for (var j = 0; j < missing.length; j += ACCOUNT_BATCH) {
            batches.push(missing.slice(j, j + ACCOUNT_BATCH));
        }
        await RPC.mapLimit(batches, WORK_CONCURRENCY, async function (batch) {
            var accts = await RPC.call('condenser_api.get_accounts', [batch]);
            var got = {};
            if (accts) {
                for (var k = 0; k < accts.length; k++) {
                    var a = accts[k];
                    if (a && a.name) got[a.name] = a;
                }
            }
            for (var m = 0; m < batch.length; m++) {
                var name = batch[m];
                var acct = got[name];
                if (acct) {
                    acctCache.set(name, { reputation: repFromRaw(acct.reputation), active: isActive(acct) });
                } else {
                    acctCache.set(name, null); // account not found / fetch failed
                }
            }
        }, onProgress);
    }
    // ------------------------------------------------ core metric per root post
    async function computeActiveFeeds(rootContent, onProgress) {
        var author = rootContent.author;
        var category = rootContent.category || '';
        var community = isCommunityCategory(category) ? category : null;

        var rebloggers = (rootContent.reblogged_by || []).slice();
        var moreRebloggers = rebloggers.length > MAX_REBLOGGERS;
        if (moreRebloggers) rebloggers = rebloggers.slice(0, MAX_REBLOGGERS);

        var candidates = new Set();

        // 1. author's followers (pre-filter by follow_api rep)
        var authorFol = await getFollowers(author);
        authorFol.reps.forEach(function (rep, name) {
            if (rep > REP_PREFILTER) candidates.add(name);
        });

        // 2. community subscribers (rep resolved later)
        var communityTotal = null;
        var communityListed = 0;
        var communitySampled = false;
        if (community) {
            var subs = await getSubscribers(community);
            communityTotal = subs.total;
            communityListed = subs.names.size;
            communitySampled = !!subs.sampled;
            subs.names.forEach(function (n) { candidates.add(n); });
        }

        // 3. followers of each resteemer (pre-filter by follow_api rep)
        var rebloggerCapped = false;
        await RPC.mapLimit(rebloggers, WORK_CONCURRENCY, async function (r) {
            var rf = await getFollowers(r);
            if (rf.capped) rebloggerCapped = true;
            rf.reps.forEach(function (rep, name) {
                if (rep > REP_PREFILTER) candidates.add(name);
            });
        });

        var names = Array.from(candidates);

        // Resolve authoritative reputation + activity for the whole union.
        await ensureAccounts(names, onProgress);

        var count = 0;
        for (var i = 0; i < names.length; i++) {
            var info = acctCache.get(names[i]);
            if (info && info.active && info.reputation > REP_THRESHOLD) count++;
        }

        // Count the posting account itself as one feed: it is always part of the
        // audience and guarantees a non-zero denominator for price-per-feed.
        count += 1;

        return {
            count: count,
            candidateCount: names.length,
            community: community,
            communityTotal: communityTotal,
            communityListed: communityListed,
            communitySampled: communitySampled,
            rebloggers: rebloggers.length,
            rebloggersCapped: moreRebloggers || rebloggerCapped,
            authorCapped: authorFol.capped
        };
    }
    function buildRow(rank, item, isReply, rootContent, feedsInfo) {
        var content = item.content;
        var p = item.payout;
        var feeds = feedsInfo.count;
        return {
            rank: rank,
            author: content.author,
            title: content.title || '(untitled)',
            url: content.url ? ('https://steemit.com' + content.url)
                             : ('https://steemit.com/@' + content.author + '/' + content.permlink),
            payoutTotal: p.total,
            payoutAuthor: p.author,
            payoutBeneficiaries: p.beneficiaries,
            payoutCurators: p.curators,
            cashoutTime: content.cashout_time,
            activeFeeds: feeds,
            pricePerFeedTotal: feeds > 0 ? p.total / feeds : null,
            pricePerFeedAuthor: feeds > 0 ? p.author / feeds : null,
            isReply: isReply,
            rootAuthor: rootContent.author,
            rootPermlink: rootContent.permlink,
            rootTitle: rootContent.title || '',
            community: feedsInfo.community,
            communityTotal: feedsInfo.communityTotal,
            communityListed: feedsInfo.communityListed,
            communitySampled: feedsInfo.communitySampled,
            candidateCount: feedsInfo.candidateCount,
            rebloggers: feedsInfo.rebloggers,
            rebloggersCapped: feedsInfo.rebloggersCapped,
            authorCapped: feedsInfo.authorCapped
        };
    }

    // -------------------------------------------------------------- main entry
    // options: { hours:Number, topN:Number }
    // ui: { progress(phase, pct, message), onRow(row), onDone(rows), onError(err) }
    async function run(options, ui) {
        var hours = options.hours;
        var topN = options.topN || DEFAULT_TOPN;
        var excludeMatchers = [];
        if (options.excludeCurated) excludeMatchers.push(isCuratorVote);
        if (options.excludeVoter) excludeMatchers.push(makeVoterMatcher(options.excludeVoter));
        var includeVoter = normVoter(options.includeVoter);
        var hasVoteFilters = excludeMatchers.length > 0 || includeVoter !== '';
        var leadMs = PAYOUT_LEAD_HOURS * 3600000;

        // --- chain context ---
        ui.progress('init', 0, 'Connecting to Steem…');
        var dgp = await RPC.call('condenser_api.get_dynamic_global_properties', []);
        var head = parseInt(dgp.head_block_number, 10);
        conv.nowMs = parseTimeMs(dgp.time) || Date.now();

        // Curation share of a payout (Steem: percent_curation_rewards / 10000).
        try {
            var fund = await RPC.call('condenser_api.get_reward_fund', ['post'], { allowNull: true, retries: 3 });
            var pct = fund && parseFloat(fund.percent_curation_rewards);
            conv.curationShare = (isFinite(pct) && pct > 0 && pct <= 10000) ? pct / 10000 : 0.5;
        } catch (e) { conv.curationShare = 0.5; }

        // --- payout window: cashout between (now + 12h) and (now + 12h + window) ---
        var payoutStartMs = conv.nowMs + leadMs;
        var payoutEndMs = payoutStartMs + hours * 3600000;

        // Posts cash out ~7 days after they are created, so scan one week earlier.
        var createdStartMs = payoutStartMs - CASHOUT_WEEK_MS;
        var createdEndMs = payoutEndMs - CASHOUT_WEEK_MS;
        var startBlock = Math.max(1, head - Math.round((conv.nowMs - createdStartMs) / MS_PER_BLOCK) - SCAN_PAD_BLOCKS);
        var endBlock = head - Math.round((conv.nowMs - createdEndMs) / MS_PER_BLOCK) + SCAN_PAD_BLOCKS;
        if (endBlock < startBlock) endBlock = startBlock;

        var blocks = [];
        for (var b = startBlock; b <= endBlock; b++) blocks.push(b);

        // --- scan for comments (top-level posts + replies) created in that range ---
        ui.progress('scan', 0, 'Scanning ' + blocks.length.toLocaleString() + ' blocks for posts paying out…');
        var seen = new Map();
        await RPC.mapLimit(blocks, SCAN_CONCURRENCY, async function (blockNum) {
            var ops = await RPC.call('condenser_api.get_ops_in_block', [blockNum, false]);
            if (!ops) return;
            for (var i = 0; i < ops.length; i++) {
                var op = ops[i];
                if (!op || !op.op || op.op[0] !== 'comment') continue;
                var d = op.op[1];
                if (!d || !d.author || !d.permlink) continue;
                var key = d.author + '/' + d.permlink;
                if (!seen.has(key)) seen.set(key, { author: d.author, permlink: d.permlink });
            }
        }, function (done, total) {
            ui.progress('scan', done / total, 'Scanning blocks… ' + done.toLocaleString() + '/' + total.toLocaleString());
        });

        if (seen.size === 0) {
            ui.onDone([]);
            return [];
        }

        // --- load content, keep only posts whose cashout falls in the window ---
        var candidates = Array.from(seen.values());
        ui.progress('content', 0, 'Loading pending payouts… ' + candidates.length + ' posts');
        var withContent = [];
        var fetched = 0;
        await RPC.mapLimit(candidates, WORK_CONCURRENCY, async function (cand) {
            var content = await RPC.call('condenser_api.get_content', [cand.author, cand.permlink], { allowNull: true });
            fetched++;
            if (fetched % 10 === 0 || fetched === candidates.length) {
                ui.progress('content', fetched / candidates.length, 'Loading pending payouts… ' + fetched + '/' + candidates.length);
            }
            if (!content || !content.author || !content.permlink) return;
            // Already paid out? (defensive; the cashout filter below covers this too.)
            if (content.last_payout && content.last_payout !== '1970-01-01T00:00:00') return;
            var cashoutMs = parseTimeMs(content.cashout_time);
            if (isNaN(cashoutMs) || cashoutMs < payoutStartMs || cashoutMs > payoutEndMs) return;
            var payout = pendingPayout(content);
            if (!(payout.total > 0)) return;
            // Optional: apply the curator/booming (exclude) and specific-voter (include) filters.
            if (hasVoteFilters && !keepByVotes(content, excludeMatchers, includeVoter)) return;
            withContent.push({ content: content, payout: payout });
        });

        withContent.sort(function (a, b) { return b.payout.total - a.payout.total; });
        var top = withContent.slice(0, topN);

        if (top.length === 0) {
            ui.onDone([]);
            return [];
        }

        // --- active feeds + rows ---
        var rows = [];
        for (var idx = 0; idx < top.length; idx++) {
            var item = top[idx];
            var content = item.content;
            var isReply = (content.depth > 0) || (content.parent_author && content.parent_author !== '');

            // Feed root = the thread's top-level post (the post itself if top-level).
            var rootContent = content;
            if (isReply) {
                var ra = content.root_author || content.author;
                var rp = content.root_permlink || content.permlink;
                if (ra !== content.author || rp !== content.permlink) {
                    try {
                        var rc = await RPC.call('condenser_api.get_content', [ra, rp], { allowNull: true });
                        if (rc && rc.author) rootContent = rc;
                    } catch (e) { /* fall back to the paying post */ }
                }
            }

            ui.progress('feeds', idx / top.length,
                'Computing active feeds for post ' + (idx + 1) + '/' + top.length + '…');

            var feedsInfo;
            try {
                feedsInfo = await computeActiveFeeds(rootContent, function (d, t) {
                    var frac = idx + Math.min(0.95, t ? d / t : 0);
                    ui.progress('feeds', frac / top.length,
                        'Computing active feeds for post ' + (idx + 1) + '/' + top.length + ' (accounts ' + d.toLocaleString() + '/' + t.toLocaleString() + ')');
                });
            } catch (e) {
                feedsInfo = { count: 0, candidateCount: 0, community: null, communityTotal: null, communityListed: 0, communitySampled: false, rebloggers: 0, rebloggersCapped: false, authorCapped: false };
            }

            var row = buildRow(idx + 1, item, isReply, rootContent, feedsInfo);
            rows.push(row);
            ui.onRow(row);
        }

        ui.onDone(rows);
        return rows;
    }

    global.SteemReport = {
        run: run,
        REP_THRESHOLD: REP_THRESHOLD,
        ACTIVITY_DAYS: ACTIVITY_DAYS,
        PAYOUT_LEAD_HOURS: PAYOUT_LEAD_HOURS,
        DEFAULT_TOPN: DEFAULT_TOPN,
        // Pure helpers exposed for testing (no side effects).
        _test: {
            parseAsset: parseAsset,
            repFromRaw: repFromRaw,
            isActive: isActive,
            beneficiaryShare: beneficiaryShare,
            pendingPayout: pendingPayout,
            parseSubscriptions: parseSubscriptions,
            isCuratorVote: isCuratorVote,
            hasCuratorVote: hasCuratorVote,
            normVoter: normVoter,
            makeVoterMatcher: makeVoterMatcher,
            keepByVotes: keepByVotes,
            conv: conv
        }
    };
})(window);