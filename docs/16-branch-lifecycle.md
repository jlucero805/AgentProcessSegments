# Branch lifecycle and terminal-head pruning

This is the operator runbook for branch prefixes and remote-head pruning in this
repository. APS automatic maintenance covers only legacy `sbox/<id>` work and local
orphan `sbox/*` refs. Deleting any other remote head, including `aps/*` and `impl/*`,
is a manual operation that requires the proof gate below.

The survey counts in [Survey snapshot](#2026-12-14-survey-snapshot) are historical.
Re-run the live audit before acting; do not treat the snapshot as current remote state.

## Prefix ownership

Only `aps/<id>` and `sbox/<id>` are created by the APS runtime. No runtime path creates
`impl/`, `fix/`, or `fallback/` branches.

| Prefix | Created by | Owner | Covered by APS maintenance? |
| --- | --- | --- | --- |
| `aps/<request-id>` | `ensureWorktree` calling `branchName` in `src/server/src/clarify/worktree.ts` when a request has a target repo | Request lifecycle / brain; agents commit in the worktree | No. Removing a worktree keeps the branch; pruning is manual. |
| `sbox/<request-id>` | Legacy pre-rebrand `ensureWorktree` calling `legacyBranchName`; reused when it is the only ref | Legacy request cleanup path / operator | Partly. Terminal rows whose stored branch is exactly `sbox/<id>` are renamed or retired locally; local orphan `sbox/*` refs can be pruned by the CLI. Remote refs are never deleted automatically. |
| `impl/...` | No APS runtime producer; created manually by an agent or operator workstream | The creating agent or operator | No. |
| `fix/...` | No APS runtime producer; created manually by an agent or operator workstream | The creating agent or operator | No. |
| `fallback/...` | No APS runtime producer; not present in the tree or remote heads when checked on 2026-12-16 | The operator, if ever created | No. |

## Lifecycle and maintenance coverage

`ensureWorktree` creates or reuses the request branch in the target repository and
`Engine` stores the returned branch in `requests.branch` when a worktree is ensured.
`removeWorktree` removes the checkout and keeps the branch, so the branch and its
commits outlive the request by design.

Three paths share the conservative rules in
[`legacy-branches.ts`](../src/server/src/maintenance/legacy-branches.ts): the terminal
`Engine.dispose` hook, the startup/hourly `LegacyBranchSweeper`, and the manual
`npm run migrate:branches` CLI. They only operate on local refs. Every path filters
request rows with `branch === sbox/<id>` and skips non-terminal, checked-out, missing,
and diverged rows. The CLI's `--prune-orphans` option scans only local
`refs/heads/sbox/` refs and archives their tips under `refs/sbox-pruned/` before
deleting the local branch.

This leaves a deliberate coverage gap:

- The legacy path does not enumerate or prune `aps/*`, `impl/*`, `fix/*`, `fallback/*`,
  unlinked refs, or any remote head.
- A row storing `aps/<id>` is not a candidate, because the filter requires the exact
  legacy `sbox/<id>` name.
- The 2026-12-14 survey found `requests.branch` was NULL for every row, so the legacy
  path did not enumerate any of the surveyed heads at all.
- Canonical and task-branch pruning, including deleting merged remote heads, is manual
  and must follow the deletion gate below.

## Deletion gate for remote terminal heads

A remote branch may be deleted only when every check below passes at deletion time.
Record the evidence before running the delete command.

1. **Record live state.** Fetch `origin/main`, record its SHA, and resolve the candidate
   branch with `git ls-remote --heads origin refs/heads/<branch>`. Record the exact live
   head SHA and make sure the commit object exists locally. Re-run the checks if either
   SHA changes.
2. **Confirm ownership and terminal state.** The branch must be linked to a request in
   `done` or `dropped`, and no open PR may use that branch as its head.
3. **Confirm it is not checked out.** `git worktree list --porcelain` must not contain
   `branch refs/heads/<branch>`.
4. **Prove containment.** Against the freshly fetched `origin/main` SHA, pass at least
   one of:
   - **Ancestor proof:** `git rev-list --count origin/main..<head>` returns `0`.
     Equivalently, `git merge-base --is-ancestor <head> origin/main` exits `0`.
   - **Recorded tree-equality proof:** `git diff --quiet origin/main <head>` exits `0`,
     with both the `origin/main` SHA and head SHA recorded alongside the command output.
5. **Retain when unproven.** Never delete a non-ancestor without recorded tree-equality
   evidence. A terminal request state, a merged PR, or a squash-merged equivalent commit
   is not proof. If the branch has unique commits and its tree differs from
   `origin/main`, retain it.
6. **Delete safely and verify.** Recheck the head SHA and proof immediately before each
   deletion. Delete one explicit branch with `git push origin --delete <branch>` only:
   no force or force-with-lease, no wildcard, and never `main`. Confirm the ref is absent
   from `git ls-remote --heads origin` afterward and confirm `origin/main` did not move
   because of the deletion.

## Copy-paste audit sequence

Run from a clean checkout. This sequence is read-only; it prints the evidence for one
branch and does not delete anything.

```bash
branch='aps/example'
git fetch origin main
main=$(git rev-parse origin/main)
inventory=$(git ls-remote --heads origin)
printf '%s\n' "$inventory" | wc -l
head=$(git ls-remote --heads origin "refs/heads/$branch" | awk 'NR == 1 { print $1 }')

if [ -z "$head" ]; then
  echo "absent: $branch"
else
  git cat-file -e "$head^{commit}" 2>/dev/null || \
    git fetch origin "refs/heads/$branch:refs/remotes/origin/$branch"
  printf 'main=%s\nhead=%s\n' "$main" "$head"
  git merge-base --is-ancestor "$head" origin/main
  echo "merge-base exit=$?"
  git rev-list --count origin/main.."$head"
  git diff --quiet origin/main "$head"
  echo "tree-diff exit=$?"
  git worktree list --porcelain
  gh pr list --repo jlucero805/AgentProcessSegments --state open --head "$branch"
fi
```

Interpretation: `merge-base` exit `0` and a `rev-list` count of `0` prove the head is an
ancestor of the recorded `origin/main`. A `rev-list` count above `0` is allowed only
when `tree-diff exit=0` is recorded as the tree-equality proof. Any nonzero `tree-diff`
status (or a failed `merge-base`) means the branch is not proven and must be retained.
If `gh` cannot query open PRs, retain the branch until the PR check can be completed.

## 2026-12-14 survey snapshot

This snapshot was recorded by the parent survey after deleting four zero-commit refs. Its
base was `origin/main` = `d8c207fa3949ec722f0828931d2757f3d4170ca2`. The survey reported
these counts and the heads below; it did not delete any of these heads. Later ref changes
are outside this snapshot.

| Measure | Count |
| --- | ---: |
| Remote heads on `origin` | 698 |
| `aps/*`/`impl/*`/`sbox/*` candidates | 289 |
| Terminal-linked candidates (`done`/`dropped`) | 128 (`done` 118, `dropped` 10; `aps/` 93, `impl/` 32, `sbox/` 3) |
| Terminal-linked ancestors of survey `origin/main` (reported safe to prune) | 14 (10 `aps/`, 3 `impl/`, 1 `sbox/`) |
| Terminal-linked non-ancestors (unique commits; retained) | 114 |
| Non-terminal candidates | 102 (101 `finalize`, 1 `merge`) |
| Unlinked candidates (no request id) | 59 (9 already merged) |

The 14 heads reported safe to prune on 2026-12-14, all linked to `done` requests, were:

- `aps/4bf3e824-05b2-4785-888a-1b391bee53ed` @ `f0dd35be0108`
- `aps/66cbc084-2a55-4c93-96c3-4b5d97eeb0a3` @ `3001e3757318`
- `aps/7c59acc2-cross-spawn-verify` @ `8fb93907841e`
- `aps/a25767f7-2adb-4da9-ae0f-bbfbc7b0123f` @ `208393fdf68f`
- `aps/b96b2594-1b00-4b31-a9dd-49b8d7adb6a4` @ `db10d1a29119`
- `aps/c7caaeb5-378a-42a9-a4a9-47f917c5805f` @ `c37d803155fc`
- `aps/cache-values-presence-759f90c3` @ `c2639f42c6fc`
- `aps/e37b4d08-413f-4e92-82b8-82467868a161` @ `7f522c312c88`
- `aps/ec8da2e4-upgrade-ancestors` @ `7091ed638c5f`
- `aps/f0725ec2-8b6a-400c-adba-db136ad82794-r2` @ `44ce7fd0afc9`
- `impl/0441ec6c-terminal-uniqueness` @ `a1eb3f8b37d6`
- `impl/0f10de77-ui-smoke-cleanup` @ `d56c693fbf01`
- `impl/8c77aa7a-turn-timeout` @ `302f490ca95e`
- `sbox/f9fd5e71-4257-46b8-8176-0485b15b6501` @ `441309cef7dc`
