# Test environments, phase 1 (plan)

Design: [`docs/design/test-environments-proposal.md`](../../design/test-environments-proposal.md), approved 2026-12-02
with D1–D12 as recommended. This plan is the owner's phase 1 scope. It covers the proposal's phase 1 plus the
smallest useful part of its phase 2: the gate step and D9.

## Scope

1. **Project CI deploys, Yoda tracks.** No deploy code in Yoda. It uses what is already stored: GitLab environments
   (`deployment` webhook, nightly sync), GitHub deployments (`deployment_status`), and MR/PR pipeline status.
2. **One shared test environment per project.** Project settings get a **Test environment** URL (PM or admin).
   The URL is refused when it matches one of the project's production URLs (Application URL marked production, or a
   production-tier environment).
3. **Deployment → work item.**
   - Merge requests record the commit that landed on the target branch (`merge_commit_sha`: GitLab merge or squash
     commit, GitHub `merge_commit_sha`).
   - A work item is **ready** on the test environment when each of its merged MRs whose repo deploys to the test
     URL (same origin, tier not production) is contained in the deployed commit.
   - Containment is checked through the code host: GitLab `repository/merge_base`, GitHub `compare`.
   - Job `test-env-check` (one work item) and `test-env-sweep` (one project). Deployment webhooks, the environment
     sync and a URL change queue a sweep.
   - States: `waiting`, `ready`, `untracked` (no deployment of the item's repos reports the test URL), `unconfirmed`
     (the host could not say).
4. **A "ready for test" gate.** Template tasks get `gate: "test-deployment"` (human tasks only). Software change and
   Bug fix gain a first QC-step task **ขึ้นระบบทดสอบ / Ready on the test environment** (role DEV). `verify` depends
   on it. Yoda accepts the gate as the system:
   - when the work item becomes `ready` (reason `deployed_to_test`);
   - at once when the project has no test environment (reason `no_test_environment`), so existing projects do not
     stall.

   Otherwise a DEV completes it by hand ("tested elsewhere"). The gate's assignment sends no notification.
5. **On the work item.** A **Test environment** panel shows:
   - the URL, an **Open the test site** button, the state, and the deployed commit and time per repo;
   - pipeline status (from the MRs);
   - the defects found while testing.

   The task page shows the same panel. The tester's assignment notification for the task after the gate (`verify`)
   names the test URL.
6. **Extension.**
   - `MappingRule.workItems` (optional, so old extensions ignore it) lists the project's work items on test.
   - The test URL becomes an `app_url` rule (merged into an identical Application URL rule if one exists).
   - The report form shows **Testing work item** and **Blocks release**.
   - `DefectReportCreate` gains `testingWorkItemId` and `blocksRelease`, and core checks the item is in the project.
7. **D9.** Template approval tasks get `heldByBlockingDefects: true` (`approve-release` in both templates). Approving
   one is refused (409 `blocking_defects`) while a defect found on that work item is still active and is
   `blocker`/`critical` or marked blocks-release. The tested item's timeline gets `defect.found`.

## Not in this phase

- Per-MR previews.
- Named testers lists (the `verify` assignee is the tester).
- The gate's 2-day timeout notice.
- Triggering deploy jobs from Yoda.
- A gate on the Defect template's retest.

These are phases 2–4 of the proposal.

## Data

Migration `0035_test_environments` (0034 is agent tasks, 1.18.0):
- `project_test_environments (project_id pk, url, updated_by, updated_at)`
- `work_item_test_status (work_item_id pk, state, details jsonb, checked_at, ready_at)`
- `merge_requests.merge_commit_sha`
- `defect_reports.testing_work_item_id`, `defect_reports.blocks_release`

Work items keep the template version they started with, so only new items get the gate and the D9 hold.

## Release

1.19.0, the next minor after main (1.18.0, agent tasks), with the changelog, docs (admin and staff guides, the extension guide), and version bumps
in every package.
