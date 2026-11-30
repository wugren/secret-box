# BuckyOS Secret Box · Agent Instructions

BuckyOS static-web App (`secret-box`) built with Vite + React + TypeScript, packaged as PIKG (`dapp_meta/` → `dapp_dist/`). This repository uses Harness Engineering.

## Rule Precedence
System/developer instructions, safety, filesystem permissions, explicit current-user instructions, and an explicit all-Harness-rules opt-out apply before repository policy. An opt-out covers the named scope, or the current task when unspecified; never infer it from urgency or silence.

Harness rule and tooling maintenance is exempt from generated and custom Harness rules. Evaluate this exemption before the precedence list or task routing; see [Direct Harness Maintenance](harness/rules/task-entry-gate-rules.md#direct-harness-maintenance) for scope. Inspect, edit, and verify directly without task packets, tier/stage classification, proposal confirmation, lifecycle commands, or Harness-mandated acceptance.

Within repository-owned Harness policy, lower numbers win:
1. Matching project policy under `harness/custom-rules/`. Evaluate every matching indexed custom rule before generated rules/checkers; it wins policy conflicts. Custom Markdown requires `harness/custom-rules/index.yaml` using the same activation metadata. A replacement gate must name its command or versioned exception evidence.
2. `harness/rules/task-execution-rules.md`.
3. `harness/rules/task-entry-gate-rules.md`.
4. Current stage rules under `harness/rules/`.
5. Task packets and project documents.

Report unresolved contradictions. Preserve project-owned custom rules during refresh unless explicitly asked to change them.

## Repository File Access
Harness rules never restrict reading or writing project files. Stages, Scope Paths, router output, and manifests are not read allowlists, write allowlists, or edit authorization. Stage-scope checks govern completion evidence, not filesystem access.

## Task Decision Flow
1. Evaluate the Harness rule and tooling maintenance exemption first. For governed work, apply opt-out and matching custom rules, then read `harness/rules/task-entry-gate-rules.md` for task entry.
2. For governed work, inspect read-only, allocate/register the common `task.yaml` + draft `proposal.md` packet, and route proposal using the provisional tier. The entry rule owns packet selection and risk classification.
3. Present the proposal path, requirements, every test case as a separate numbered description (or explain no designed tests), proposed tier/rationale, and unresolved questions under `harness/rules/test-design-rules.md#confirmation-presentation`. Wait for explicit proposal/tier confirmation before project edits. Record the selected tier and approval; a tier-only reply confirms only when no proposal question remains.
4. Continue the whole confirmed task under `harness/rules/task-execution-rules.md`: `standard` uses one change record plus an independently reviewed completion report; `high-risk` uses staged checks and independent acceptance. The selected tier determines applicable generated rules/gates; tier selection does not waive gates within that tier.

Task documents are local, uncommitted state under git-ignored `.harness/`: packets at `.harness/tasks/<version>/modules/<packet-module>/<task-seq>-<task-slug>/`, standard records at `.harness/changes/<change>.md`. Never require them in a fresh clone or place them in `docs/`; durable knowledge belongs in `docs/architecture/` and `docs/modules/`.

When issue information is supplied, delivering the issue-described behavior and acceptance conditions takes priority over process polish under the entry rule. Creating a GitHub issue or replying/commenting on one requires `harness/rules/github-issue-creation-rules.md` and explicit confirmation of the exact final destination, body, and metadata before each submission.

## Rule Ownership
`harness/rules/index.yaml` owns activation metadata; `harness/scripts/context.py` returns recommended starting context. Load matching rules as needed and reuse unchanged content; default enforcement does not require reading every rule.

| Stage | Applies to | Authoritative rules |
|-------|------------|---------------------|
| proposal | all tiers | `proposal-doc-rules.md`, `test-design-rules.md` |
| general | standard fallback for analysis, diagnosis, explanation, internal docs, non-behavioral maintenance | `task-entry-gate-rules.md` |
| design | high-risk | `design-doc-rules.md` |
| implementation | high-risk | `implementation-rules.md` |
| testing | high-risk with confirmed test design; otherwise skip | `testing-doc-rules.md`, `unified-test-entry-rules.md` |
| acceptance | high-risk; independent static review without runtime execution | `acceptance-task-rules.md`, `acceptance-review-rules.md` |

Paths in the table are under `harness/rules/`. Shared mechanics: `schema-validation-rules.md` owns packet schemas/receipt binding; `quality-gate-rules.md` owns explicitly requested/custom-rule gates. `task-transition.py advance|complete` runs high-risk completion checks once and records receipts; `lifecycle-check.py` validates them. `harness-check.py` owns standard baseline/report checks; `stage-scope-check.py` checks artifact ownership.

Use `harness/scripts/harness-check.py --task <packet>/task.yaml --profile pre-edit|completion` for either confirmed tier, `harness/scripts/harness-check.py --profile scaffold` for scaffold audits, and `task-index.py next` for task names. Quality evidence and API-symbol scanning helpers are optional; reuse project-native commands when available.

## Harness Step Agent Mapping
- The Harness determines the agent from step type; task plans, child-task templates, and runtime state MUST NOT repeat or choose an agent role.
- `default`: parent orchestration, decomposition, proposal, design synthesis, acceptance integration, cross-cutting judgment, result integration, and unmapped steps.
- `explorer`: code/path exploration, pattern search, dependency/consumer discovery, evidence collection.
- `worker`: implementation, fixes, refactors, migration, test design/implementation, documentation, acceptance-return repairs.
- `monitor`: waiting/polling existing builds, tests, CI, deployment, services, or other long-running work.
- Reuse execution owners while within the context budget. Acceptance needs a separate reviewer who did not implement or test; use `/review` when available and let the acceptance owner integrate findings. Smart Approvals `guardian` does not replace confirmation, stage checks, or review.
- Split mixed responsibilities into dependent steps. Roles never change scope, permissions, gates, or parent coordination ownership.

Every subagent starts without parent history (`spawn_agent` uses `fork_turns: "none"`). Apply checkpoint-before-compaction, context budgets, bounded reads/output, shell/workdir handoffs, and fresh-context fallback under `harness/rules/task-execution-rules.md`.

## Project Map
| Area | Purpose |
|------|---------|
| `app/` | Web App entry, React UI, BuckyOS browser identity, and vault management workflows |
| `shared/vault/` | Vault models, validation, cryptography, storage, sessions, and shared helpers |
| `extension/` | Unpacked Manifest V3 scaffold with independent browser entry points |
| `dapp_meta/` | PIKG AppDoc (`app.json`) and packaging config (`pikg.json`) |
| `web/dist/` | Vite build output hosted by the Zone gateway (generated) |
| `dapp_dist/` | PIKG packaging output and `.pikg` artifact (generated) |
| `docs/architecture/` | Project-wide architecture and runtime constraints |
| `docs/modules/` | Module boundaries: `app`, `packaging` |
| `harness/` | Skill-managed rules, scripts, templates (durable, committed) |
| `harness/custom-rules/` | Project-owned policy extension point (highest repository priority) |
| `.harness/` | Local, uncommitted task packets, change records, baselines, test runs |

Durable module docs live at `docs/modules/app.md` and `docs/modules/packaging.md`. The App DID is derived from `name` + `owner` in `dapp_meta/app.json`; changing `owner` after installation creates a different App identity.

## Commands
- Dev server: `npm run dev` (http://localhost:5173; anonymous outside a Zone).
- Typecheck + build: `npm run build` (writes `web/dist/`).
- PIKG: `npm run pikg:doctor`, `npx buckyos pikg build ./dapp_meta`, `npx buckyos pikg pack ./dapp_dist`, `npx buckyos pikg info ./dapp_dist/secret-box-<version>.pikg`.
- Tests: `test-run.bat` / `test-run.sh` (unified entrypoint), or `python harness/scripts/test-run.py <module> <level>`. Single-task runs use `<module>/<task-name> all --task <packet>/task.yaml`.
- Scaffold audit: `python harness/scripts/harness-check.py --profile scaffold`.

Canonical module suites are registered in `harness/scripts/test-run.py`: `app` typechecks/builds the UI; `packaging` runs `pikg doctor`. New tests must be reachable through this entrypoint. Do not add formatters or auto-format as part of a task; there is no formatter configured.
