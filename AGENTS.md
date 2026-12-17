## PR and production routing

This repository's source, PRs, CI, reviews, merges and releases are on AICOUNTLY Dev Lab (private Forgejo). GitHub is retired for this work: don't use `gh`, GitHub APIs, repository variables, Actions or Pages, and don't open, sync or merge GitHub PRs. There is no route variable to read any more.

Follow `docs/dev-lab-operations.md` in `aicountly/aicountly-private-lab`, and use the approved `devlab` client with your own agent account, never the owner's:

1. `devlab login -Agent <claude|codex> -ExpectedLogin <your login>`, then `devlab clone` or `devlab fetch` so you start from the current `main`.
2. Work on a feature branch such as `claude/<topic>`. `devlab push` refuses `main`, `master`, `release` and `production`.
3. Open the PR with `devlab pr-create` and notes that cover Problem, Changes, Validation, Deployment impact, Rollback and Handoff. Then stop.
4. Only the owner requests CI (`/ci`), records the owner review (`lab/owner-review`), sets commit statuses, merges and posts `/deploy`. Never type or imitate those.
5. Merges are fast-forward only. If `main` moves first, rebase the branch onto the new `main` and push again; CI and review then restart on the new head.
6. Production releases run in the 20:00-08:00 IST window.
