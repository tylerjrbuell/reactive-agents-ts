<!-- Thanks for contributing! Keep it tight — control > magic. -->

## Summary

<!-- One paragraph. What changed, why now. -->

## Type
- [ ] Feature
- [ ] Bug fix
- [ ] Refactor / chore
- [ ] Docs
- [ ] Research artifact / spike

## Changes
<!-- Bullet list of user-visible changes. Mention any new packages, exports, or removed APIs. -->

## Evidence
<!-- Required for feature / behaviour-changing PRs. Link to:
     - test file(s) added or modified
     - harness report under wiki/Research/Harness-Reports/ (if a research claim)
     - changeset under .changeset/ -->

- [ ] Tests added / updated
- [ ] `.changeset/` entry added (if user-visible)
- [ ] Docs updated (if applicable)
- [ ] `bun test` + `bun run build` pass locally

## Warden coverage
<!-- Required when the PR changes files a warden owns (`bun run repo scope <files>` names the owner).
     One row per file, directory (`dir/`) or glob; `warden` must be an owner of the file; `report` is the
     UpwardReport status or id. CI (`warden-coverage`) re-runs when you edit this body.
     Example row:
     | tools/repo/src/lib/ | tooling-warden | completed (wg-123) | -->

| path | warden | report |
|---|---|---|

### Unwarded edits
<!-- Owned files edited without their warden, as `- path (reason)`. Any owned file listed here fails CI:
     dispatch the warden and move the file to the table. -->
none

## Breaking changes
<!-- None / list them. -->

## Related
<!-- Closes #N, Refs #N. Link to North Star section / spec if relevant. -->
