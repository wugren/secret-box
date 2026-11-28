# Module: packaging

- Level: project module
- Owner: `did:bns:wugren100`
- Current/Active Task: none

## Responsibility
PIKG AppDoc and packaging configuration: App identity, permissions, window/service tips, web subpackage binding, and the build/pack/install command flow.

## Inputs
- `dapp_meta/app.json` (DID, name, owner, version, permissions, selector type).
- `dapp_meta/pikg.json` (output dir, pikg file name, `web` subpackage → `../web/dist`).
- `web/dist/` produced by the `app` module.
- `buckyos` CLI (local `node_modules` binary or installed control-plane CLI).

## Outputs
- `dapp_dist/` (APPDOC object, package metadata, `.buckyos-pikg-dist.json`).
- `secret-box-<version>.pikg` install artifact.

## Dependencies
- Internal: `app` module build output.
- External: `buckyos` CLI/PIKG schema.

## Contracts
- `did == did:bns:<name>.<owner>`; `owner` participates in identity derivation.
- `pikg_file` must match `app.json.version`.
- Every required subpackage referenced by `pikg.json` must exist before `pikg build`.
- Upgrades increment App version and keep the PIKG file name in sync.

## Scope Paths
`dapp_meta/**`, `package.json`, `package-lock.json`

## Verification
`python harness/scripts/test-run.py packaging all` → `npm run pikg:doctor`.
