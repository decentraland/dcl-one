# PR merge verification

An advance on the target branch alone does not require a sync push, fresh CI
or another review. Keep passing results for the current PR head unless a
target change affects the PR or conflicts with it. Respect required branch
checks and merge queue rules throughout.

1. **Read the reviews.** Read review bodies and inline comments, including approving
   reviews. A concrete report that the PR fails when combined with the target branch
   blocks merging. Reproduce it on the merge candidate and record a passing check for
   the fix or evidence that the reported failure does not apply.
2. **Verify what was tested.** Read the PR head and target branch name from GitHub. Get
   the live target tip with `git ls-remote origin refs/heads/<target-branch>` and fetch
   both commits. Identify the target revision covered by each relevant CI job
   from its checkout log.

   - For a checkout of the current PR head, use
     `git merge-base <target-tip-sha> <head-sha>`.
   - For a test merge, take its SHA from the job's checkout log or the local
     test record. Fetch the commit if needed and read its parents with
     `git show -s --format=%P <tested-merge-sha>`. Use the first parent as the
     tested target revision only if the second parent is the current PR head.
     A different head counts as missing evidence in step 3.

   If the tested target differs from the live tip, [assess the changes](#target-branch-changes).
   Treat a job whose checkout cannot be verified as missing evidence in step 3.
3. **Verify the jobs and steps.** Use the merge candidate's workflow definitions and
   the affected paths to identify relevant builds, tests and guards, including checks
   added on the target branch. Open their runs and confirm the relevant steps ran and
   passed. A green summary can omit skipped jobs and checks added after the run.
   Run missing checks against the candidate before merging.
4. **Recheck before merging.** Fetch the two SHAs again immediately before merging.
   If the PR head changed, repeat steps 1–3 for the new head. If only the target
   moved, apply [Target branch changes](#target-branch-changes) to the new commits.
   Recheck branch rules and repeat step 3's check discovery if rules or relevant
   workflows changed. If further checks are needed, let them finish and repeat
   this step. Once all checks and reviews are satisfied, a clean merge with
   unrelated changes can proceed without waiting for the target to settle.
   For a direct merge, pass
   `--match-head-commit <head-sha>` with GitHub CLI and merge immediately after the
   recheck. This pins the PR head. The target can still advance during that interval.
   Enable auto-merge only when the target already requires an up-to-date branch and
   every check in step 3, or uses a merge queue that runs and requires those checks on
   `merge_group`. Otherwise merge manually after verification. Disable auto-merge
   before pushing a new head and repeat verification before re-enabling it. An
   authorized approval override leaves these verification steps in force.
5. **Verify the result.** Record the merge SHA and inspect its relevant post-merge CI.
   For a direct squash merge, compare its first parent with the verified target tip to
   detect a target advance during the merge. Report any failure with its run or job
   link and compare it with the preceding target revision to identify regressions
   introduced by the merge.

## Target branch changes

Use Git with `--write-tree` support (check `git merge-tree -h`). Run
`git merge-tree --write-tree <target-tip-sha> <head-sha>` to check for
conflicts without pushing. Exit 0 means a clean merge or squash. This check
does not predict conflicts when rebasing individual commits. Exit 1 with a tree ID
and conflict details means conflicts. Investigate other failures, including
missing commits, before proceeding.

Group jobs by the target revision they tested in step 2 (`<tested-target-sha>`).
For each group, use `<tested-target-sha>` as `<previous-tip-sha>` unless
the PR's review report in `.agent-work/` records
a completed assessment for the same head, jobs and tested revision. In that
case, use the last assessed tip and account for cumulative effects. Checks
required by earlier assessments must still pass even if later changes are
unrelated.

Run `git merge-base --is-ancestor <previous-tip-sha> <target-tip-sha>`.
On exit 0, inspect `git diff <previous-tip-sha> <target-tip-sha>`. On exit 1,
stop using the saved tip but keep all checks the earlier assessment required.
Inspect `git diff <tested-target-sha> <target-tip-sha>` to cover both removed
and added changes. On other errors, fetch missing commits and retry. If the
saved tip is unavailable, start from `<tested-target-sha>`. If that revision
is unavailable too, follow step 3 for missing evidence.

Trace how the changes affect the PR through callers, shared contracts,
dependencies, build inputs and relevant CI workflows. File overlap alone
does not establish impact. Record the PR head, jobs, tested revisions and
assessed tip in the review report. Explain which results still apply and
which checks need to run again.

- **Clean merge with unrelated changes.** Reuse CI and review. Leave the branch
  untouched unless branch rules require it to be up to date. In that case,
  update once per verification round, repeat steps 1–3 for the new head and return to step 4.
  If another advance blocks a manual merge, repeat step 4 against the new tip.
- **Impact or conflict.** Identify the affected behavior and checks. Resolve
  conflicts and run fresh CI for the affected checks on the combined result.
  Prefer testing the merge candidate without pushing to the PR. Rerunning
  an old job on its original checkout cannot test a newer target. For a
  separate test merge, verify its tree matches the clean `merge-tree` result
  for those parents. Record the candidate SHA, both parents (target first),
  command or run link and result in the review report. Local checks can
  supplement CI but cannot replace required GitHub checks. Update the
  branch only when needed to deliver a fix, resolve a conflict or satisfy a
  required check or branch rule. Combine necessary changes into one push where possible.
  Limit follow-up analysis to the interaction, resolutions and new findings.
  Reuse unaffected evidence and obtain any required review of a new head.
