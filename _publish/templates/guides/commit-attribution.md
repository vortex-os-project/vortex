# Credit contributors to a change

Apply this to development work in any repository, subject to its contribution policy and the user's disclosure preferences. The same test applies to people, AI agents (including you) and bots, regardless of provider or account access.

## Before each commit

1. Check the staged change against the work and handoffs that produced it. Credit each contributor whose substantive work is included, such as code, tests, documentation or an applied patch from a review. A suggestion to investigate, review alone, running checks, opening a PR or merging it does not establish authorship.
2. Keep the Git author. Check both author and committer identities for unintended disclosure. For each additional author, use a name and email verified for that contributor and approved for the repository's audience. Prefer a verified no-reply address. Never guess an address, reuse the operator's identity for an agent, or publish private details. If attribution is restricted or an identity is missing, omit that trailer and flag the gap privately. Record the role where permitted.
3. Leave a blank line after the message body and put one `Co-authored-by: Name <email>` line per additional author in the final trailer block. Preserve existing valid credits. Check what the host already adds and avoid duplicates, including multiple sessions using the same identity.

## After each commit, before pushing

With the new commit at HEAD, inspect the author, committer and entire message with `git log -1 --format="Author: %an <%ae>%nCommitter: %cn <%ce>%n%B"`. Run `git log -1 --format="%(trailers:key=Co-authored-by)"` to check which credits Git actually parsed, including automatic additions. If the key filter is unavailable, run `git log -1 --format="%(trailers)"` and check the `Co-authored-by` lines in the complete trailer block. Report missing credits. Hold the push if any identity is misattributed or unsafe to disclose until the problem is resolved. Do not rewrite published history to add credit.

## Pull requests and squashes

- Record review-only contributions and checks separately in the PR description or worklog. Include what was reviewed and the result. Respect the same disclosure limits.
- Before a squash, check the primary author and co-authors of **each** source commit against the work retained in the combined change. Compare that list with the proposed final message. Preserve eligible co-authors once each, excluding the final author. If someone else merges, provide the approved trailer block to keep and flag omissions. When the merged commit is available, verify its authorship on the target branch.
- This guide grants no permission to publish, push or merge. The hosting service controls how it displays contributions.
