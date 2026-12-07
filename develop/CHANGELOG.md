# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-beta.1] - 2026-12-07

First public beta. The report scans the Steem blockchain for posts that are about
to pay out, ranks them by **price per active feed**, and lists them in a sortable
table.

### Added

- Static GitHub Pages site reporting the top Steem posts about to pay out, ranked
  by **price per active feed**.
- Payout-window presets (1 / 2 / 4 / 8 / 12 h) plus a custom-hours box, and an
  adjustable **posts** count (default 30).
- Pre-payout block scan of the creation window (~7 days before cashout) so payouts
  are reported **before** they happen — the window starts **12 hours before payout**.
- Per-post columns — total payout, author payout, beneficiary payout, active feeds,
  price/feed (total) and price/feed (author) — all estimated from on-chain pending
  values (SBD ≈ USD).
- **Active feeds** metric: the filtered union of the author's followers, the post's
  community subscribers (full list via the SteemWorld SDS index), and the followers
  of every resteemer — keeping accounts with reputation > 35 that were active within
  60 days, plus the posting account itself. Replies use the thread's top-level post
  for the audience.
- Every column is sortable (click or <kbd>Enter</kbd>); empty values sort last; the
  table **defaults to descending by price per feed (total)**.
- Vote filters (all resolved in a single `active_votes` scan):
  - a checkbox to **exclude** posts voted by `steemcurator01`–`steemcurator09` or
    `booming01`–`booming03`;
  - an **include voter** field to show *only* posts a specific account voted;
  - an **exclude voter** field to hide posts a specific account voted.
- Reply rows show the thread's root title; community/reply badges; and `*` warnings
  when the public node truncates a list.
- Embedded [VAAS](https://github.com/remlaps/vaas) ad widget pinned as a footer bar.
- Resilient JSON-RPC client with exponential backoff + jitter and a concurrency pool
  (`mapLimit`).
- In-page footer explaining how the numbers are computed, with MIT license and
  source links; MIT `LICENSE` file.

### Changed

- Report lead time changed from **11 hours to 12 hours** before payout.
- Corrected the final-12-hour voting explanation: a late vote changes a post's
  payout *value* — its influence declines **linearly** to ~0 at cashout — but it
  can **not** change the payout *time* (`cashout_time` is fixed at creation + 7 days).
- The results table now defaults to **descending by price per feed (total)**.
- Version is surfaced in the page footer.

### Notes

- Payouts are **estimates** that move with votes and price until cashout.
- Community subscriber lists come from the SteemWorld SDS index; the public node's
  `bridge.list_subscribers` (newest ~250, no pagination) is only a fallback.

[Unreleased]: https://github.com/remlaps/steem-ppaf-report/compare/v0.1.0-beta.1...HEAD
[0.1.0-beta.1]: https://github.com/remlaps/steem-ppaf-report/releases/tag/v0.1.0-beta.1
