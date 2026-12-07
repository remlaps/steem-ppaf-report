# Architecture & metric notes

This document records *why* the report is built the way it is, including the
public-API behaviours that were verified against `https://api.steemit.com`.

## Pipeline

```
 window (hours, N)
      |
      v
 payout window = [now + 12h, now + 12h + N]         (posts about to pay out)
      |
      v
 creation range = payout window - 7 days            (Steem cashout = created + 7d)
      |
      v
 for each block in range: condenser_api.get_ops_in_block(block, false)
      +- collect  comment  (top-level posts and replies)
      |
      v
 get_content(author, permlink) for every candidate
      +- keep only   cashout_time in payout window   (absorbs block-time drift)
      +- rank by pending total payout
      |
      v
 for each top-N post:
    feed root = the post itself if depth 0, else its thread's top-level post
    active feeds = |filter( followers(author)  U  subscribers(community)
                             U  followers(each resteemer) )|
    price/feed = payout / active feeds
```

## Payout columns are pending estimates

Posts have not paid out yet, so the columns come from the node's pending values
(`get_content` -> `set_pending_payout`):

```
total         = pending_payout_value            (author gross + curators)
curators      = total * curation share         (curator_payout_value reads 0 until cashout; ~50%)
author gross  = total - curators
beneficiaries = author gross * (sum of beneficiary weights / 10000)
author        = author gross - beneficiaries    (author's net)
```

Beneficiary weights are integers in 1/100 of a percent, so 1500 = 15%. This keeps the
"total = author + beneficiaries + curators" identity that the post-payout version had,
and it does not need a price/vests conversion because `pending_payout_value` already
comes back denominated in SBD.

## Cashout timing

- `STEEM_CASHOUT_WINDOW_SECONDS` = 7 days: a comment's `cashout_time` is fixed at
  `created + 7 days`. Votes do **not** move it, so a post cannot drift in or out of the
  payout window once the block scan has run.
- `STEEM_UPVOTE_LOCKOUT_SECONDS` = 12 hours (the "reverse auction" window): during the final
  12 hours before cashout the influence of a vote — upvote **or** downvote — declines
  **linearly** toward zero at `cashout_time`. A late vote can therefore change the
  (estimated) payout *value* but never the payout *time*. The report still filters each
  candidate on the authoritative `cashout_time` returned by `get_content`.

## Active feeds

For the feed root post, the union of three sources is filtered to accounts that are
both **reputation > 35** and **active within 60 days**.

- **Followers** — `follow_api.get_followers(account, last, 'blog', 1000)`, paginated
  by the last follower name (inclusive start; de-duplicated). Each entry already carries
  the account's display reputation, which is used as a cheap pre-filter before the
  authoritative check.
- **Community subscribers** — the post's `category`, when it matches `^hive-\d+$`.
  Retrieved in full from the SteemWorld SDS index
  (`sds.steemworld.org/communities_api/getCommunitySubscriptions/<community>`); the
  node's `bridge.list_subscribers` (newest ~250) is only a fallback.
- **Resteemers** — `get_content().reblogged_by`, then each resteemer's followers.

Reputation and activity are finalised via batched `condenser_api.get_accounts`
(500 per call). Display reputation is computed from the raw integer with
`rep = max(0, (log10(|raw|) - 9) * 9 + 25)`. "Active" means any of `last_vote_time`,
`last_post`, `last_root_post`, `last_account_update` falls within 60 days.

## Verified public-API behaviours (and limits)

| Capability | Method | Notes |
|-----------|--------|-------|
| Posts by creation time | `condenser_api.get_ops_in_block(block, false)` | `comment` ops are regular (non-virtual) operations. |
| Pending payout + cashout | `condenser_api.get_content` | returns `cashout_time`, `created`, `pending_payout_value`, `curator_payout_value`, `beneficiaries`, `reblogged_by`, `depth`, `root_author`/`root_permlink`. |
| Followers (+rep) | `follow_api.get_followers` | paginates to 1000/page over the full list. |
| Community info | `bridge.get_community` | returns `subscribers` count. |
| Community subs (full) | SteemWorld SDS `communities_api/getCommunitySubscriptions/<community>` | complete list, CORS-open. |
| Community subs (fallback) | `bridge.list_subscribers(community)` | **only the newest ~250; no pagination.** |
| Accounts | `condenser_api.get_accounts([names])` | raw `reputation` + `last_*` activity timestamps. |

The SteemWorld SDS index supplies the complete subscriber list; `bridge.list_subscribers`
(which exposes only the newest ~250) is kept only as a fallback, which the UI marks with
`*` when it is used.

## Reliability

`steem.js` retries every call with exponential backoff + jitter, and treats an
intermittent `null` result as a retryable failure (the node returns these under load).
All bulk work runs through `mapLimit` (12 for block scans, 8 for account/content
fetches) and results are memoised per account / community for the page session, so
re-runs and overlapping posts are cheap.