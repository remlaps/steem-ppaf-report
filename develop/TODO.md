# December 7, 2026
## Changes needed in the steem-ppaf-report repo
- [x] Change cutoff time from 11 hours before payout to 12 hours before payout.
- [x] Add a checkbox to filter out posts with votes by steemcurator01 through steemcurator09 and booming01 to booming03.
- [x] Fix this verbiage:  "a vote in the final 12 hours can shift a post's cashout_time;".  It can change the value, but it cannot change the payout time.
- [x] Add some text explaining that upvote and downvote impact declines, linearly, during the final 12 hours.
- [x] Add MIT licensing, an MIT licensing statement on the github page, and a link to the github repo on the github page.

## Additional changes made this session
- [x] Add an "include voter" text field that shows only posts voted by a specific account (case-insensitive; shares a single active_votes scan with the curator/booming checkbox).
- [x] Add an "exclude voter" text field next to it that hides posts voted by a specific account, reusing the same single scan.
- [x] Change the default results sort to descending by payout per active feed (total), highest first.