# Steem Payout Report — Price per Active Feed

A static GitHub Pages site that reports the **top 20 Steem posts that paid out** in a
chosen time window, ranked and annotated with **price per active feed**.

Pick a window (1 / 4 / 8 / 12 hours, or a custom number of hours); the page scans the
Steem blockchain for that window and lists the biggest payouts with these columns:

| Column | Meaning |
|--------|---------|
| **Payout (total)** | All reward ops the post generated — author + beneficiaries + curators — in SBD (≈ USD). |
| **Payout (author)** | The author's net payout (`author_reward`). |
| **Payout (beneficiaries)** | Sum of `comment_benefactor_reward` ops. |
| **Active feeds** | Unique accounts (see definition below). |
| **Price / feed (total)** | total payout ÷ active feeds. |
| **Price / feed (author)** | author payout ÷ active feeds. |

Every column is sortable: click a header (or focus it and press <kbd>Enter</kbd>) to sort,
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

For a payout on a **reply** (a comment), the audience is measured from the thread's
**top-level post** — its author, community and resteemers — while the payout columns
stay the reply's own amounts.

## How the numbers are produced (pipeline)

1. **Window → blocks.** Steem blocks are 3 s, so a window maps to a block range.
2. **Scan virtual ops.** Every block in range is scanned for `author_reward`,
   `comment_benefactor_reward`, and `curation_reward`.
3. **Rank & fetch.** Posts are ranked by grand-total payout; `get_content` is pulled for
   the leaders to get title / URL / community / resteemers.
4. **Active feeds.** For each top post, the three feed sets are enumerated
   (`follow_api.get_followers`, `bridge.list_subscribers`), de-duplicated, and resolved
   via batched `condenser_api.get_accounts` to apply the reputation and activity filters.

All payout values are converted to SBD using the on-chain feed
(`get_current_median_history_price`) and the VESTS ratio from dynamic global properties —
so the columns never depend on the ambiguous `total_payout_value` field.

## Files

| File | Purpose |
|------|---------|
| `index.html` | The page |
| `style.css` | Styling |
| `steem.js` | JSON-RPC client with retry/backoff + a concurrency pool |
| `report.js` | The report engine (block scan → ranking → active-feed computation) |
| `app.js` | UI wiring (time-frame controls, progress, sortable results table) |
| `docs/ARCHITECTURE.md` | Deeper notes on the metric and API choices |
| `scripts/validate.js` | Node check of the pure helpers + live connectivity/scan smoke test (`node scripts/validate.js`) |
| `scripts/e2e.js` | Node end-to-end smoke run of the engine on a small live window (`HOURS=0.1 TOPN=2 node scripts/e2e.js`) |

## Known limitations

- **"Active" is a shortcut.** It uses account `last_vote_time` / `last_post` /
  `last_root_post` / `last_account_update` timestamps, not a full history scan, so an
  account whose only recent action was a transfer is treated as inactive. This keeps the
  computation feasible in the browser.
- **Community subscribers are capped.** The public node's `bridge.list_subscribers`
  accepts only a community name and returns at most ~250 subscribers with no pagination.
  For communities larger than that, the subscriber component is a *sample* (flagged with
  `*` in the table and shown as "sampled N of M").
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
(production from `master`, previews from other branches). Set the repo's **Settings →
Pages** source to the `gh-pages` branch, root folder.

Data is read directly from `https://api.steemit.com` in the browser.
