# Architecture & metric notes

This document records *why* the report is built the way it is, including the
public-API behaviours that were verified against `https://api.steemit.com`.

## Pipeline

```
 window (hours)
      │
      ▼
 block range  =  [head − ceil(hours·3600/3), head]        (Steem block time = 3s)
      │
      ▼
 for each block: condenser_api.get_ops_in_block(block, virtual=true)
      └─ collect  author_reward | comment_benefactor_reward | curation_reward
      │
      ▼
 rank posts by grand-total payout  =  author + beneficiaries + curators (SBD)
      │
      ▼
 get_content() for the leaders → title, url, category, reblogged_by, depth,
                                 root_author / root_permlink
      │
      ▼
 for each top-N post:
     feed root = the post itself if depth 0, else its thread's top-level post
     active feeds = |filter( followers(author)  ∪  subscribers(community)
                              ∪  followers(each resteemer) )|
     price/feed = payout ÷ active feeds
```

## Payout columns come from reward ops (not `total_payout_value`)

The three payout columns are derived from the virtual operations and converted to
SBD using:

- `sbdPerSteem = base / quote` from `condenser_api.get_current_median_history_price`
  (base is the SBD leg, quote the STEEM leg), and
- `steemPerVest = total_vesting_fund_steem / total_vesting_shares` from dynamic
  global properties.

Author/benefactor reward ops carry `{sbd_payout, steem_payout, vesting_payout}`;
curation ops carry `{reward: "N VESTS"}`. Converting all of them avoids relying on
`total_payout_value`, whose semantics are ambiguous. (Sanity check: for a real post,
`author_reward` converted this way matched its `total_payout_value` to the third
decimal.)

`author_reward` is the author's **net** payout after beneficiary shares are removed,
so `total = author + beneficiaries + curators` is additive without double counting.

## Active feeds

For the feed root post, the union of three sources is filtered to accounts that are
both **reputation > 35** and **active within 60 days**.

- **Followers** — `follow_api.get_followers(account, last, 'blog', 1000)`, paginated
  by the last follower name (inclusive start; de-duplicated). Each entry already carries
  the account's display reputation, which is used as a cheap pre-filter before the
  authoritative check.
- **Community subscribers** — the post's `category`, when it matches `^hive-\d+$`.
  Retrieved with `bridge.list_subscribers(community)`.
- **Resteemers** — `get_content().reblogged_by`, then each resteemer's followers.

Reputation and activity are finalised via batched `condenser_api.get_accounts`
(500 per call). Display reputation is computed from the raw integer with
`rep = max(0, (log10(|raw|) − 9)·9 + 25)`. "Active" means any of `last_vote_time`,
`last_post`, `last_root_post`, `last_account_update` falls within 60 days.

## Verified public-API behaviours (and limits)

| Capability | Method | Notes |
|-----------|--------|-------|
| Paid-out posts | `condenser_api.get_ops_in_block(block, true)` | `author_reward` etc. present as virtual ops. |
| Post metadata | `condenser_api.get_content` | has `category`, `reblogged_by`, `depth`, `root_author`/`root_permlink`. |
| Followers (+rep) | `follow_api.get_followers` | paginates to 1000/page over the full list. |
| Community info | `bridge.get_community` | returns `subscribers` count. |
| Community subs | `bridge.list_subscribers(community)` | **accepts only the community name; capped at ~250, no pagination.** |
| Accounts | `condenser_api.get_accounts([names])` | raw `reputation` + `last_*` activity timestamps. |

The `bridge.list_subscribers` cap is the one unavoidable external limitation; for
communities larger than ~250 subscribers the subscriber component is a sample, which
the UI marks with `*` and "sampled N of M".

## Reliability

`steem.js` retries every call with exponential backoff + jitter, and treats an
intermittent `null` result as a retryable failure (the node returns these under load).
All bulk work runs through `mapLimit` (12 for block scans, 8 for account/content
fetches) and results are memoised per account / community for the page session, so
re-runs and overlapping posts are cheap.
