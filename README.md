# Steem Payouts per Active Feed

A static GitHub Pages site that reports the **top 30 Steem posts that are about to pay
out**, ranked and annotated with **price per active feed**.

Pick a payout window (1 / 2 / 4 / 8 / 12 hours, or a custom number of hours); the page
scans the Steem blockchain for the posts whose cashout falls in that window and lists the
biggest ones. The window is measured **before payout**: it stretches from **12 hours before
payout to 12 + N hours before payout**, so you see the payouts that are coming up rather
than the ones that already happened. A **posts** box beside the custom window sets how
many rows to show (default 30). Optional vote filters sit beside it: an **exclude
steemcurator / booming votes** checkbox hides any post voted by `steemcurator01`–`steemcurator09`
or `booming01`–`booming03`; an **include voter** box shows *only* posts voted by the
specific account you type; and an **exclude voter** box hides posts voted by a specific
account (all account boxes are case-insensitive, and blank means "no filter").

| Column | Meaning |
|--------|---------|
| **Payout (total, est.)** | Estimated total payout at cashout — author gross + curators — from `pending_payout_value` (SBD ≈ USD). |
| **Payout (author, est.)** | Author's estimated net payout at cashout: author gross minus beneficiary shares. |
| **Payout (beneficiaries, est.)** | Estimated beneficiary payout, derived from the post's beneficiary weights. |
| **Active feeds** | Unique accounts (see definition below). |
| **Price / feed (total)** | estimated total payout ÷ active feeds. |
| **Price / feed (author)** | estimated author payout ÷ active feeds. |

By default the table is sorted by **price per feed (total)**, highest first. Every column
is sortable: click a header (or focus it and press <kbd>Enter</kbd>) to sort,
click it again to reverse. Numeric columns start with the largest value first, and cells
that have no value (`—`, e.g. price per feed when a post has no active feeds) always sort
last. Rows stream in as they are computed and stay in the chosen order.

## How "active feeds" is defined

**Active feeds** for a post = the size of the filtered union of:

1. **followers of the post author**
2. **subscribers of the post's community** (the `hive-####` category)
3. **followers of every account that resteemed the post**

…keeping only accounts that:

- have **reputation > 35**, and
- have been **active in the last 60 days** (a vote, post/comment, or profile update).

**Plus the posting account itself**, which is always counted as one feed — so the count is
never zero and `price per feed` is always defined.

For a payout on a **reply** (a comment), the audience is measured from the thread's
**top-level post** — its author, community and resteemers — while the payout columns
stay the reply's own amounts.

## How the numbers are produced (pipeline)

1. **Payout window → creation window.** Steem cashes a post out ~7 days after creation,
   so posts paying out between `now + 12h` and `now + 12h + N` were created about one
   week earlier.
2. **Scan comment ops.** Every block in that creation range is scanned with
   `get_ops_in_block(block, false)` for `comment` operations (top-level posts and replies).
3. **Filter by cashout & rank.** `get_content` is pulled for each candidate; a post is
   kept only if its `cashout_time` lands inside the payout window. Posts are ranked by
   the pending total payout.
4. **Active feeds.** For each top post, the three feed sets are enumerated
   (`follow_api.get_followers`, `bridge.list_subscribers`), de-duplicated, and resolved
   via batched `condenser_api.get_accounts` to apply the reputation and activity filters.

Payout columns are estimated from on-chain pending values:

```
total         = pending_payout_value            (author gross + curators)
curators      = total * curation share         (curator_payout_value reads 0 until cashout; ~50%)
author gross  = total − curators
beneficiaries = author gross × (sum of beneficiary weights / 10000)
author        = author gross − beneficiaries
```

## Files

| File | Purpose |
|------|---------|
| `index.html` | The page |
| `style.css` | Styling |
| `steem.js` | JSON-RPC client with retry/backoff + a concurrency pool |
| `report.js` | The report engine (pre-payout block scan → cashout filter → ranking → active feeds) |
| `app.js` | UI wiring (payout-window controls, progress, sortable results table) |
| `vaas/vaas.js`, `vaas/vaas.css` | Vendored [VAAS](https://github.com/remlaps/vaas) "Visibility as a Service" widget (MIT) - a self-contained ad ticker that rotates @null beneficiary posts and promo transfers. |
| `docs/ARCHITECTURE.md` | Deeper notes on the metric and API choices |
| `scripts/validate.js` | Node check of the pure helpers + sorting + a live pre-payout scan smoke test (`node scripts/validate.js`) |
| `scripts/e2e.js` | Node end-to-end smoke run of the engine on a live window (`HOURS=1 TOPN=1 node scripts/e2e.js`) |
| `LICENSE` | MIT license. |
| `CHANGELOG.md` | Version history ([Keep a Changelog](https://keepachangelog.com/) / [SemVer](https://semver.org/)); current version is in `VERSION`. |

## Ad widget (VAAS)

The page embeds the [VAAS](https://github.com/remlaps/vaas) drop-in widget (`vaas/vaas.js` +
`vaas/vaas.css`, MIT). It polls the chain independently and rotates an ad ticker every ~90 s
between @null-beneficiary posts and promo transfers to `null`. It is themed to match this
page through the `theme` object passed to `VAAS.init()` and rendered as a fixed bar pinned
to the bottom of the viewport (`position: 'fixed'`), so it reads like a page footer; the page
reserves bottom padding so the site footer is never hidden behind it.

## Known limitations

- **Payouts are estimates.** `pending_payout_value` is priced at the current feed and can
  move with votes or price right up until cashout.
- **Late votes change value, not timing.** A post's `cashout_time` is fixed at creation
  + 7 days, so votes never push a payout in or out of the window. In the final 12 hours
  before cashout, however, the influence of an upvote or downvote declines **linearly** to
  essentially zero at payout time — a late vote can nudge the (estimated) payout *value*,
  but it cannot change the payout *time*.
- **"Active" is a shortcut.** It uses account `last_vote_time` / `last_post` /
  `last_root_post` / `last_account_update` timestamps, not a full history scan, so an
  account whose only recent action was a transfer is treated as inactive. This keeps the
  computation feasible in the browser.
- **Community subscribers.** The full subscriber list comes from the SteemWorld SDS index
  (`sds.steemworld.org/communities_api/getCommunitySubscriptions/<community>`). If that
  service is unavailable, the report falls back to the public node's `bridge.list_subscribers`,
  which returns only the newest ~250 with no pagination; those rows are flagged with `*`.
- **Resteemers may be truncated.** A `get_content` response can cap `reblogged_by` for
  very heavily-resteemed posts, so those followers can be undercounted.
- **Cost grows with the window.** A 12 h window scans ~14,400 blocks; large custom
  windows take longer. Progress is shown live and rows appear as they finish.

## Run locally

It's a plain static site — no build step. Serve the folder and open `index.html`:

```
npx serve .
# or: python -m http.server
```

## Deployment

`.github/workflows/deploy-pages.yml` publishes the site to the `gh-pages` branch on push
(production from `master`; `develop` and `feature/*` branches auto-publish previews, and
any branch can be deployed via a manual *Run workflow*). Set the repo's **Settings →
Pages** source to the `gh-pages` branch, root folder.

Data is read directly from `https://api.steemit.com` in the browser.

## Release workflow

- **`master`** — production; the GitHub default. Only tested, releasable code lands here,
  and each merge is a release tagged `vX.Y.Z`.
- **`develop`** — integration branch for the next release; feature branches land here and
  are tested on the `develop` preview.
- **`feature/<name>`** — one branch per change, cut from `develop` and merged back via
  pull request.

To ship a release: merge `feature/*` → `develop` (test the preview), bump `VERSION` and add
a `CHANGELOG.md` section, then merge `develop` → `master`. The `master` push deploys
production; tag `vX.Y.Z` from `master` afterwards.

## License

Released under the [MIT License](LICENSE).

- **Source:** [github.com/remlaps/steem-ppaf-report](https://github.com/remlaps/steem-ppaf-report)
- The vendored VAAS ad widget (`vaas/`) is also MIT-licensed — see [remlaps/vaas](https://github.com/remlaps/vaas).