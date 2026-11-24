# VS Code ROM Import and Regeneration Plan

Date: 2026-11-12

Status: Implementation and focused verification recorded below. Open acceptance items remain unchecked.

Make a new ROM project usable through **Import → Build/Run**. When evidence changes, use **Regenerate → Review → Apply**. Preserve native Git merging, editable source and research, immutable generation verification, original-ROM equality, and recovery.

Check implementation items when their changes and focused validation are complete. Check acceptance items only after observing the required behavior. Record final commands and results in the completion record. Source paths below are relative to the repository root.

## Investigation baseline

- [x] Inspect the wizard, SNES/NES initialization, launches, language-server configuration, and regeneration, including existing uncommitted changes.
- [x] Import the Power Slide ROM in temporary projects through the current CLI and bundled VS Code worker; confirm both rebuild byte-identically to the original.
- [x] Confirm the first Prepare changes only `.uttori/generation.json` and `.uttori/generation-input-archive.json`: initialization omits the toolchain snapshot that Prepare includes.
- [x] Confirm rerunning Analyze creates another metadata-only generation in the reproduction: the archived evidence manifest changed only its revision from `4` to `6`.
- [x] Confirm repeated Prepare can return the same candidate while clearing its preview, requiring another Preview before Apply.
- [x] Confirm historical logs show `.DS_Store` and `.uttori-asm/cache/...` blocking Apply, plus the reported `source/disassembly/uttori-asm.config.json` error.
- [x] Compare initial source with the next Prepare through both current bundles; observe no assembly differences, including `bank-000`.

The delayed `bank-000` substitution remains unconfirmed. The exact origin of the stale `disassembly` setting also remains unconfirmed; no hardcoded `source/disassembly` path was found in the inspected source. Live ares launches and the full test suite were not run during investigation.

The generated project was removed from `/Users/matthew/uttori/power-slide-sfx` for fresh-import acceptance. Preserve its original ROM, images, and existing `.gitignore`.

## Execution order

| Pass | Work | Exit condition |
| --- | --- | --- |
| 1 | Item 4A: generation stability; item 6: export parity | Unchanged inputs produce unchanged source and generation identity; valid previews survive identical preparation. |
| 2 | Item 1: current-folder initialization; item 3: ignores | Existing input folders initialize safely without unrelated changes or generated Git noise. |
| 3 | Item 5: configuration resolution | Builds and language features agree on the selected project, including after switching folders. |
| 4 | Item 2: launch integration; item 4B: workflow UI | Original/rebuilt launches work, and the ordinary workflow has no unnecessary Git steps. |

- [ ] Complete pass 1 and its focused checks.
- [ ] Complete pass 2 and its focused checks.
- [ ] Complete pass 3 and its focused checks.
- [ ] Complete pass 4 and its focused checks.
- [ ] Complete shared final validation and end-to-end acceptance.

## 1. Allow New Project to use the current folder

**Finding:** `SourceController.create` uses a save dialog; SNES initialization rejects every existing directory. NES already has partial support for folders containing original inputs.

**Implementation**

- [x] Offer **Current Folder**, **Choose Folder**, and **New Folder**; make the destination explicit in multi-root workspaces.
- [x] Reuse existing NES publication behavior where appropriate and give SNES/NES consistent destination validation.
- [x] Generate and verify in temporary staging, then publish only intended project files into the selected directory.
- [x] Preflight actual file collisions and report their paths. Preserve original ROMs, images, README content, `.gitignore`, and `.vscode` customizations.
- [x] Handle existing Git repositories without replacing `.git`, resetting history, or staging unrelated files. Keep the new-repository `update-ref HEAD` bootstrap out of this path.
- [ ] Preserve the original index and working files on failure/cancellation; clean up only temporary files owned by initialization.
- [x] Select the completed project and reveal its actual entry source after successful publication.

**Acceptance**

- [x] Initialize directly in `power-slide-sfx` with its ROM, images, and `.gitignore` present; do not create another project directory.
- [ ] Cover a new directory, existing empty directory, existing input directory, and existing Git repository.
- [x] Verify existing file contents and unrelated staged changes survive.
- [ ] Verify collisions, cancellation, failed ROM verification, and Git commit failures leave no partially published project or damage to existing files.

**Code to change:** `packages/vscode-extension/src/source/controller.ts`, `packages/plugin-snes/src/disassembler/source-initialize.ts`, `packages/plugin-65xx/src/nes/source-initialize.ts`, and shared source-workflow contracts only where required.

## 2. Create original-ROM and rebuilt-ROM launch profiles

**Finding:** initialization creates `tasks.json`, but no launch configurations or settings. Secret of Mana's “Golden ROM” profile points at a rebuilt output, so copying it would not satisfy the original-ROM requirement.

**Implementation**

- [x] Create **Run/Debug Original ROM** using the private original-ROM binding and a debug map verified against that original content.
- [x] Retain or reconstruct the original baseline map from verified generation data so later source edits cannot pair a rebuilt map with the original ROM. Preserve header/content hash semantics.
- [x] Create **Run/Debug Rebuilt ROM** using `sourceProject: true` and the exact successful ROM/debug-map pair returned by the build.
- [x] Reuse `configuredEmulatorRuntime` and existing launch helpers; keep machine-specific emulator locations in the runtime binding.
- [x] Use the local fork at `fixtures/external/ares`. Reuse a valid runtime selection or guide configuration once when missing; do not create emulator copies under game projects or temporary directories.
- [x] Generate relevant SNES editor/capture defaults and paths from the selected project configuration. Keep game-specific Secret of Mana paths and research limits out of generic defaults.
- [x] Merge launch, settings, and task entries without replacing custom entries or duplicating defaults on retry. Preserve valid JSON-with-comments customizations.
- [ ] Store saves and local runtime outputs under ignored project-local paths and preserve the runtime selection after reopening. The desktop run verified the project-local save path; reopen acceptance remains open.

**Acceptance**

- [x] Launch both ROM profiles after a fresh import using the actual ares desktop runtime.
- [x] Make a controlled source edit; verify only the rebuilt profile changes, while the original profile still uses original bytes and a matching map.
- [x] Verify a failed build cannot launch a stale rebuilt artifact.
- [ ] Reopen the workspace and verify profiles, runtime selection, saves, and custom settings persist.
- [ ] Verify missing/invalid runtime paths produce an actionable setup error without corrupting project configuration.

**Code to change:** target initializers, `packages/vscode-extension/src/debug/session.ts`, `packages/vscode-extension/src/runtime/binding.ts`, and extension settings/launch contributions as needed.

## 3. Install complete, idempotent ignore defaults

**Finding:** SNES initialization ignores only `.uttori-local` and `node_modules`. Logs show `.DS_Store` and assembler caches blocking Apply; NES has more complete defaults.

**Implementation**

- [x] Share relevant default rules between SNES and NES initialization.
- [x] Cover `.DS_Store`, `.uttori-local/`, `.uttori-asm/`, dependencies, and temporary original-ROM/capture input paths outside private storage.
- [x] Preserve existing rules/comments and append missing defaults without duplication on retry.
- [x] Verify effective ignore behavior, including existing negation rules, rather than checking only for matching text.
- [x] Keep source, research declarations, project configuration, launch settings, and editable binary assets trackable; avoid broad rules hiding source assets.
- [x] Stage only initialization-owned files. Do not automatically untrack or delete existing user files.

**Acceptance**

- [x] Use `git check-ignore` to verify representative originals, captures, saves, caches, and `.DS_Store` paths are ignored.
- [x] Verify assembly, research, `.uttori` declarations, `.vscode` defaults, and editable assets remain trackable.
- [x] Run import, build, indexing, and emulator launch; verify no unexpected working-tree changes or Apply blockers.
- [ ] Apply default setup twice; verify the second run changes no setup files.

**Code to change:** SNES/NES source initializers and the smallest shared setup helper needed by both.

## 4. Remove metadata churn and simplify regeneration

### 4A. Stabilize generation inputs and preview state

**Finding:** initialization and Prepare capture different archives; unchanged analysis advances the evidence revision; identical Prepare clears a valid preview.

- [x] Capture the same complete generation inputs during initialization and Prepare, including `.uttori/toolchain-snapshot.json`.
- [x] Make unchanged analysis publication idempotent so unchanged derived facts do not produce revision-only regeneration work.
- [x] Preserve concurrency and input-freshness checks. Do not remove revision validation or ignore genuine evidence/research changes merely to suppress diffs.
- [x] Reuse the accepted generation for unchanged inputs and report no changes without requiring a merge or checkpoint.
- [x] Preserve a preview when its candidate and source snapshot are unchanged; invalidate it when either changes.
- [x] Keep status/refresh operations read-only with respect to tracked project files.
- [x] Narrow Git watcher triggers for temporary files, caches, and unrelated repository activity; retain real HEAD, index, merge, and source-change detection.

**Acceptance**

- [x] Verify `init → Prepare → Preview` proposes no changes when inputs are unchanged.
- [x] Repeat Analyze/Prepare/Preview; verify no metadata-only diffs, unnecessary commits, or lost valid previews.
- [ ] Change research or retained evidence; verify the candidate/preview becomes stale for the correct reason.
- [ ] Verify source edits, branch switches, external staging, and external merges still refresh the correct state.
- [ ] Exercise cancellation and worker restart without losing the previous valid candidate or recovery state.

**Code to change:** `packages/workflows/src/source.ts`, target initialization/generation code, `packages/plugin-snes/src/disassembler/project-initializer.ts`, analysis publication in `packages/disassembler/src/storage/sqlite-store.ts`, `packages/disassembler/src/source-project/generation.ts`, `packages/disassembler/src/source-project/merge.ts`, and `packages/vscode-extension/src/source/git-watch.ts`.

### 4B. Reduce the ordinary user workflow

- [x] Show **Ready to Build** after successful initialization and unchanged regeneration.
- [x] Keep **Build/Run** available for saved source independently of ordinary Git dirtiness and pending regeneration work.
- [x] Make **Regenerate** perform required analysis/preparation and open the preview. Keep catalog repair and exceptional prerequisites out of the normal sequence.
- [x] Make **Apply** perform the previewed native merge, validate the result, and finish its commit automatically when conflict-free and unchanged since review.
- [x] Include saved source, research, and capture-catalog changes in the same conflict-free reviewed merge commit. Require a checkpoint if the preview conflicts with saved changes.
- [x] Show manual conflict resolution, staging, and **Finish** when conflicts or validation/recovery conditions require them.
- [x] Preserve Abort and interrupted-operation recovery, including build failures and commit-hook failures after Apply. Do not silently discard edits or bypass verification.
- [x] Update Home, status bar, command enablement, notifications, generated README text, and CLI guidance to describe the same workflow.

**Acceptance**

- [x] Build and run after import without a Prepare/Preview/Apply cycle.
- [x] Build saved, uncommitted source without a checkpoint requirement.
- [ ] Complete conflict-free regeneration through **Regenerate → Review → Apply**, including validation and the merge commit.
- [ ] Exercise a real conflict: preserve edits, resolve/stage, Finish, and verify the build.
- [ ] Exercise abort and failed validation; verify no unvalidated merge is reported as complete.
- [ ] Verify genuine provenance and toolchain changes remain visible and reviewable.

**Code to change:** `packages/vscode-extension/src/source/workflow.ts`, `packages/vscode-extension/src/source/build-coordinator.ts`, `packages/vscode-extension/src/source/controller.ts`, Home/project presentation, and shared workflow orchestration.

## 5. Unify configuration discovery and contain LSP failures

**Finding:** the loader resolves `asm.configFile` against the opened workspace while source-project selection independently reads `.uttori/project.json`. Logs confirm repeated `power-slide-sfx/source/disassembly/uttori-asm.config.json` failures; the stale setting's original source is not established.

**Implementation**

- [x] Resolve the selected source project's `buildConfig` once from its owning root; use it consistently for builds, language-server settings, and editor views.
- [ ] Define/test precedence between the manifest, deliberate folder-specific overrides, and standalone assembly settings; identify invalid inherited overrides clearly.
- [x] Resolve analysis/evidence bindings from the selected project rather than copied `disassembly/analysis` paths.
- [ ] Refresh configuration on project selection, manifest edits, workspace-folder changes, and settings changes; clear stale overrides when settings are removed.
- [ ] Report missing/malformed configuration once with its resolved path and an actionable repair/open action.
- [x] Prevent document-symbol requests from repeatedly surfacing config failures as `-32603`; preserve usable read-only features from valid state while keeping rename dependent on current valid analysis.
- [x] Recover after configuration correction without requiring an editor restart.

**Acceptance**

- [x] Open the project root and its source folder; verify both resolve the intended project/configuration.
- [ ] Open multiple projects and switch between Power Slide and Secret of Mana; verify settings do not leak.
- [x] Test missing, malformed, corrected, and removed overrides, including stale `disassembly/uttori-asm.config.json` settings.
- [x] Verify outlines recover without repeated request errors and rename never uses invalid/stale analysis.

**Code to change:** `packages/vscode-extension/src/extension.ts`, `packages/vscode-extension/src/source/project-path.ts`, selected-project configuration handling, `packages/language-server/src/server.ts`, and `packages/plugin-loader-node/src/configuration.ts` only where shared resolution requires it.

## 6. Guarantee complete symbol substitution on initial import

**Finding:** current CLI and worker reproductions produced identical initial and subsequent assembly. Initialization and Prepare use different export setup paths. The delayed substitution report needs a targeted reproduction before assigning a root cause.

**Implementation**

- [x] Capture a failing cold-import example through the actual extension, recording worker identity and exact `bank-000` operand differences. If unreproduced, record that limitation instead of claiming a root-cause fix.
- [x] Compare initialization/Prepare snapshot preparation, research projection, recipes, and symbol-resolution inputs; align divergent setup using existing export primitives.
- [ ] Add a fixture covering hardware-register defines, RAM names, forward labels, and bank-sensitive operands in the initial bank.
- [x] Preserve operand width, bank mirrors, and address-space semantics when substituting symbols.
- [x] Preserve numeric operands when evidence does not justify a unique symbol.

**Acceptance**

- [ ] Verify a cold import contains every justified substitution before a second Prepare.
- [x] Compare initialization and next Prepare under identical inputs; require no assembly changes.
- [ ] Compare cold/warm export-cache results through the CLI and bundled worker.
- [x] Verify both generated outputs remain byte-identical to the original ROM.

**Code to change:** `packages/plugin-snes/src/disassembler/source-initialize.ts`, `packages/plugin-snes/src/disassembler/source-generation.ts`, `packages/plugin-snes/src/disassembler/source-export.ts`, and shared snapshot preparation where a reproduction demonstrates a mismatch.

## Shared tests and final validation

Extend existing suites. Use synthetic ROM fixtures for automated tests and the local Power Slide ROM for manual acceptance.

- [x] Extend `packages/cli/tests/source.test.ts` and corresponding NES initialization tests for folder publication, defaults, failure cleanup, and first-Prepare parity.
- [x] Extend generation/merge tests for unchanged identities, preview reuse/invalidation, conflicts, and interrupted recovery.
- [ ] Extend export tests for initial substitutions and byte preservation.
- [x] Extend language-server tests for precedence, failure containment, and recovery.
- [ ] Extend extension tests for wizard choices, default merging, workflow state, runtime binding, and launch artifacts.
- [x] Extend `packages/vscode-extension/tests/source/process-client.test.ts` and relevant extension-host acceptance tests to exercise the real bundled worker.
- [x] Review changed code for meaningful JSDoc, non-obvious ordering/invariant comments, stale explanations, and nested ternaries.
- [x] Run focused tests and target-specific builds during implementation; record meaningful failures and fixes.
- [x] Rebuild the CLI with `npm run cli:build` after shared generator/exporter/workflow changes.
- [x] Rebuild the extension and regeneration worker with `npm run vscode:build` after those changes.
- [ ] Ensure the active editor uses the rebuilt extension/worker; update its installed copy when applicable and reload as needed. Record the actual bundle identity.
- [x] Verify Prepare and Preview through the active editor, in addition to CLI/source tests.
- [x] Run `graphify update .` after implementation changes.
- [x] Run the full `npm test` suite once after all package edits and bundle rebuilds finish. Repeat only if later relevant changes or new failures invalidate it; do not mark implementation complete until it passes.
- [ ] Complete other repository-required checks. Run coverage only when required by the task or repository checks.

## End-to-end acceptance

- [x] Record the original ROM hash and existing `power-slide-sfx` contents before testing.
- [ ] Use **New Project → Current Folder**; verify original files and existing ignore rules are preserved.
- [x] Verify settings, tasks, profiles, and ignores are ready without manual copying.
- [x] Open `bank-000`; verify justified substitutions and outline behavior before another regeneration.
- [x] Build immediately and verify unmodified output equals the original ROM content.
- [x] Run/debug both profiles using the local ares desktop runtime.
- [x] Edit saved source and build/run without committing; verify the original launch remains unchanged.
- [x] Regenerate unchanged inputs twice; verify no metadata-only review, extra commit, or lost valid preview.
- [x] Introduce a meaningful research/evidence change and complete review/apply; verify an unrelated source edit survives. The CLI acceptance copy added `L_PowerSlideReset` and retained an unrelated comment through a verified native merge.
- [ ] Exercise one conflict and one cancellation/recovery path without data loss.
- [ ] Reopen and switch project contexts; verify runtime selection, configuration, and language features.
- [x] Confirm Git status contains only intentional source/research changes and the original ROM remains untracked.
- [ ] Record final evidence below; close each item only when its acceptance checks pass.

## Completion record

| Evidence | Result |
| --- | --- |
| Implementation commits or reviewed diff | Working-tree diff. Direct import created generation `fa9b04f043e81353d57b79ea880b4b4e890491f8` in `power-slide-sfx`. |
| Focused tests and commands | CLI SNES/NES initialization, real worker Prepare/Preview, native merge recovery, configuration reload smoke, and extension workflow tests. `npm run typecheck`, `npm run check:boundaries`, `npm run docs:check`, `npm run check:runtimes`, CLI/sidecar help, and LSP smoke passed. |
| CLI and extension build results | `npm run make-types`, `npm run cli:build`, `npm run lsp:build`, `npm run sidecar:build`, and `npm run vscode:build` passed. |
| Active editor/worker identity | VS Code 1.146.0 isolated extension host using rebuilt worker SHA-256 `796b0fdac3952ca29936ec61b2e786b5f20e9bf05e919099a9368ba7df15e5ab`. |
| Original/rebuilt ROM content hashes | Both `efabfa4f27d9ec2567caf2bfe16d2e0ba6039649913db5170f5f8d29b7cc2daa` before edits. All four PNG hashes matched their original files. Existing ignore contents remained an exact prefix. |
| Prepare/Preview no-change results | Direct desktop import and isolated CLI import reused the accepted generation. The desktop Preview source and result trees matched. Repeated worker Analyze/Prepare preserved the preview. |
| Original/rebuilt ares launches | Both generated F5 profiles reached a native debug stop using the local fork desktop build, before and after an uncommitted immediate-operand edit. Only the rebuilt ROM hash changed. |
| Conflict, cancellation, and recovery | Native Git tests covered conflict stages, checkpoint preservation, abort, failed validation, and interrupted merge/commit recovery. Automatic clean Apply verified by the linked SNES migration test and a Power Slide research-label change in a disposable CLI project. A follow-up desktop smoke in VS Code 1.146.0 verified Import Capture → Regenerate → Apply with no catalog checkpoint. The merge commit included both the capture catalog and the generation. The follow-up host used worker SHA-256 `e3bc1beeb50e71965220da3b4ae2df67f517c2883acfadb49de879d405e6399a`. The NES regression also verified staging and untracked-file restoration after Abort. A later test of Secret of Mana candidate `98904c75` in a disposable copy staged 133 paths, matched review tree `87ba3a83`, restored all 80 original changes on Abort, and built and committed that same tree on retry. The rebuilt VS Code worker independently passed the combined Apply desktop smoke. |
| Final full `npm test` result | `npm test -- --concurrency=4` passed with 5,362 tests and 10 skipped. The earlier run overlapped a rebuild and had transient toolchain-identity failures, worker timeouts, and stale workflow test expectations. |
| Remaining limitations, including `bank-000` reproduction | Cold Power Slide import produced `STY.w INIDISP` and a usable outline before Prepare. The delayed substitution did not reproduce. The desktop test invoked the worker directly for initialization, then used the real editor commands for Build and Regenerate and launched both generated profiles by name. Wizard clicks, reopen/switch acceptance and an interactive conflict remain open. Git source projects use the manifest build config. Folder-specific assembly overrides apply to standalone projects. Repository-wide formatting and lint flagged unrelated fixture formatting and existing lint findings. |
