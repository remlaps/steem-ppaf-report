/* ============================================================
 * report.js — the Steem payout report engine.
 *
 * Given a time window, it finds the top posts that PAID OUT in that window
 * and computes, per post, a "price per active feed".
 *
 * PIPELINE
 *   1. Map the window to a block range (Steem block time = 3s).
 *   2. Scan every block's virtual ops and collect the three payout ops:
 *        author_reward              -> author's net payout
 *        comment_benefactor_reward  -> beneficiary payouts
 *        curation_reward            -> curator payouts
 *      Payout columns are derived purely from these ops (converted to SBD via
 *      the on-chain feed price + vests ratio), so they never depend on the
 *      ambiguous `total_payout_value` field.
 *   3. Rank posts by grand-total payout, fetch get_content for the leaders,
 *      keep the top N.
 *   4. For each post, compute its "active feeds" (see computeActiveFeeds) and
 *      emit a row. Reply posts use their thread's top-level (root) post for
 *      the active-feeds audience, while their payout columns stay their own.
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

    // Conversion factors resolved at the start of each run.
    var conv = { sbdPerSteem: 0, steemPerVest: 0, nowMs: 0 };

    // ---------------------------------------------------------------- utils
    // Parse a Steem amount string ("1.773 STEEM", "0.000 SBD", "2850.6 VESTS").
    function parseAsset(s) {
        if (s == null) return { amount: 0, symbol: '' };
        var str = String(s).trim();
        var m = str.match(/^(-?[\d.]+)\s*([A-Z]+)$/);
        if (!m) return { amount: parseFloat(str) || 0, symbol: '' };
        return { amount: parseFloat(m[1]) || 0, symbol: m[2] };
    }

    // Convert an author/benefactor reward op {sbd_payout, steem_payout, vesting_payout} -> SBD.
    function rewardToSbd(op) {
        var sbd = parseAsset(op.sbd_payout).amount;
        var steem = parseAsset(op.steem_payout).amount;
        var vests = parseAsset(op.vesting_payout).amount;
        return sbd + (steem + vests * conv.steemPerVest) * conv.sbdPerSteem;
    }

    // Convert a curation_reward op ({reward:"N VESTS"}) -> SBD.
    function curationToSbd(op) {
        var vests = parseAsset(op.reward).amount;
        return vests * conv.steemPerVest * conv.sbdPerSteem;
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
        // get_accounts / get_dynamic_global_properties return "YYYY-MM-DDTHH:MM:SS" (UTC).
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

    // Subscribers of a community. NOTE: the node's bridge.list_subscribers takes
    // only the community name and returns a capped slice (~250); there is no
    // pagination on this API. We also grab the advertised total for transparency.
    function getSubscribers(community) {
        if (subsCache.has(community)) return subsCache.get(community);
        var promise = (async function () {
            var names = new Set();
            var total = null;
            try {
                var com = await RPC.call('bridge.get_community', [community, ''], { allowNull: true, retries: 4 });
                if (com && typeof com.subscribers === 'number') total = com.subscribers;
            } catch (e) { /* ignore */ }
            // The bridge is flaky and sometimes returns an empty array; retry a few
            // times before accepting an empty sample (only when we know total > 0).
            for (var attempt = 0; attempt < 3 && names.size === 0; attempt++) {
                if (attempt > 0) await RPC.sleep(400 * attempt);
                try {
                    var list = await RPC.call('bridge.list_subscribers', [community], { allowNull: true, retries: 4 });
                    if (list && list.length) {
                        for (var i = 0; i < list.length; i++) {
                            var v = list[i] && list[i].value;
                            if (v && v[0]) names.add(v[0]);
                        }
                    }
                } catch (e) { /* keep trying */ }
            }
            return { names: names, total: total };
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
        var communitySampled = 0;
        if (community) {
            var subs = await getSubscribers(community);
            communityTotal = subs.total;
            communitySampled = subs.names.size;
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

        return {
            count: count,
            candidateCount: names.length,
            community: community,
            communityTotal: communityTotal,
            communitySampled: communitySampled,
            rebloggers: rebloggers.length,
            rebloggersCapped: moreRebloggers || rebloggerCapped,
            authorCapped: authorFol.capped
        };
    }

    function buildRow(rank, item, isReply, rootContent, feedsInfo) {
        var e = item.e;
        var content = item.content;
        var total = e.authorSbd + e.benefactorSbd + e.curationSbd;
        var feeds = feedsInfo.count;
        return {
            rank: rank,
            author: content.author,
            title: content.title || '(untitled)',
            url: content.url ? ('https://steemit.com' + content.url)
                             : ('https://steemit.com/@' + content.author + '/' + content.permlink),
            payoutTotal: total,
            payoutAuthor: e.authorSbd,
            payoutBeneficiaries: e.benefactorSbd,
            payoutCurators: e.curationSbd,
            activeFeeds: feeds,
            pricePerFeedTotal: feeds > 0 ? total / feeds : null,
            pricePerFeedAuthor: feeds > 0 ? e.authorSbd / feeds : null,
            isReply: isReply,
            rootAuthor: rootContent.author,
            rootPermlink: rootContent.permlink,
            community: feedsInfo.community,
            communityTotal: feedsInfo.communityTotal,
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
        var topN = options.topN || 20;

        // --- chain context ---
        ui.progress('init', 0, 'Connecting to Steem…');
        var dgp = await RPC.call('condenser_api.get_dynamic_global_properties', []);
        var head = parseInt(dgp.head_block_number, 10);
        conv.nowMs = parseTimeMs(dgp.time) || Date.now();

        var price = await RPC.call('condenser_api.get_current_median_history_price', []);
        var baseSBD = parseAsset(price.base).amount;     // SBD side
        var quoteSTEEM = parseAsset(price.quote).amount; // STEEM side
        conv.sbdPerSteem = quoteSTEEM > 0 ? baseSBD / quoteSTEEM : 0;
        var tvf = parseAsset(dgp.total_vesting_fund_steem).amount;
        var tvs = parseAsset(dgp.total_vesting_shares).amount;
        conv.steemPerVest = tvs > 0 ? tvf / tvs : 0;

        // --- block range ---
        var startBlock = Math.max(1, head - Math.ceil(hours * 3600 / BLOCK_TIME_SEC));
        var blocks = [];
        for (var b = startBlock; b <= head; b++) blocks.push(b);

        // --- scan payout ops ---
        ui.progress('scan', 0, 'Scanning ' + blocks.length.toLocaleString() + ' blocks…');
        var posts = new Map();
        function entry(author, permlink) {
            if (!author || !permlink) return null;
            var key = author + '/' + permlink;
            var e = posts.get(key);
            if (!e) {
                e = { author: author, permlink: permlink, authorSbd: 0, benefactorSbd: 0, curationSbd: 0, hasPayout: false };
                posts.set(key, e);
            }
            return e;
        }

        await RPC.mapLimit(blocks, SCAN_CONCURRENCY, async function (blockNum) {
            var ops = await RPC.call('condenser_api.get_ops_in_block', [blockNum, true]);
            if (!ops) return;
            for (var i = 0; i < ops.length; i++) {
                var op = ops[i];
                if (!op || !op.op) continue;
                var type = op.op[0];
                var data = op.op[1];
                if (!data) continue;
                if (type === 'author_reward') {
                    var ea = entry(data.author, data.permlink);
                    if (ea) { ea.authorSbd += rewardToSbd(data); ea.hasPayout = true; }
                } else if (type === 'comment_benefactor_reward') {
                    var eb = entry(data.author, data.permlink);
                    if (eb) { eb.benefactorSbd += rewardToSbd(data); eb.hasPayout = true; }
                } else if (type === 'curation_reward') {
                    var ec = entry(data.comment_author, data.comment_permlink);
                    if (ec) { ec.curationSbd += curationToSbd(data); ec.hasPayout = true; }
                }
            }
        }, function (done, total) {
            ui.progress('scan', done / total, 'Scanning blocks… ' + done.toLocaleString() + '/' + total.toLocaleString());
        });

        // --- rank by grand total ---
        var ranked = [];
        posts.forEach(function (e) {
            if (e.hasPayout) ranked.push({ e: e, total: e.authorSbd + e.benefactorSbd + e.curationSbd });
        });
        ranked.sort(function (a, b) { return b.total - a.total; });

        if (ranked.length === 0) {
            ui.onDone([]);
            return [];
        }

        // --- fetch content for the leaders (a margin above topN for skips) ---
        var toFetch = ranked.slice(0, Math.max(topN * 3, topN + 20));
        ui.progress('content', 0, 'Loading post details… ' + toFetch.length + ' posts');
        var withContent = [];
        var fetched = 0;
        await RPC.mapLimit(toFetch, WORK_CONCURRENCY, async function (candidate) {
            var content = await RPC.call('condenser_api.get_content',
                [candidate.e.author, candidate.e.permlink], { allowNull: true });
            fetched++;
            if (fetched % 5 === 0 || fetched === toFetch.length) {
                ui.progress('content', fetched / toFetch.length, 'Loading post details… ' + fetched + '/' + toFetch.length);
            }
            if (content && content.author && content.permlink) {
                withContent.push({ e: candidate.e, total: candidate.total, content: content });
            }
        });
        withContent.sort(function (a, b) { return b.total - a.total; });
        var top = withContent.slice(0, topN);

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
                feedsInfo = { count: 0, candidateCount: 0, community: null, communityTotal: null, communitySampled: 0, rebloggers: 0, rebloggersCapped: false, authorCapped: false };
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
        // Pure helpers exposed for testing (no side effects).
        _test: {
            parseAsset: parseAsset,
            rewardToSbd: rewardToSbd,
            curationToSbd: curationToSbd,
            repFromRaw: repFromRaw,
            isActive: isActive,
            conv: conv
        }
    };
})(window);
