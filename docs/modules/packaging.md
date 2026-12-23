# Module: packaging

- Level: project module
- Owner: `did:bns:wugren100`
- Current/Active Task: none

## Responsibility
PIKG AppDoc and packaging configuration: App identity, permissions, window/service tips, web subpackage binding, and the build/pack/install command flow.

## Inputs
- `dapp_meta/app.json` (DID, name, owner, version, permissions, selector type).
- Dev builds read `etc/node_identity.json` under `BUCKYOS_ROOT` (default `C:\buckyos` on Windows or `/opt/buckyos` elsewhere). Production builds read `channels/production.json` independently.
- `dapp_meta/pikg.json` (output dir, pikg file name, `web` subpackage → `../web/dist`).
- `web/dist/` produced by the `app` module.
- `buckyos` CLI (local `node_modules` binary or installed control-plane CLI).

## Outputs
- `dapp_dist/` (APPDOC object, package metadata, `.buckyos-pikg-dist.json`).
- `secret-box-<version>.pikg` install artifact.
- `npm run pack_dev` and `npm run pack_production` write independent packages in `dist/dev/` and `dist/production/`. Both commands run offline after dependency installation.
- Each dev build regenerates the Git-ignored `channels/dev.json` with only the channel name, Zone DID and owner DID. Credentials remain outside the project.
- The web payload includes `downloads/secret-box-extension.zip`. Vite builds it from a clean extension directory with the same AppDoc aliases as the page. A failed extension build stops packaging. Standalone releases in `extension/releases/` are never inputs.

## Dependencies
- Internal: `app` module build output.
- External: `buckyos` CLI/PIKG schema.

## Contracts
- `did == did:bns:<name>.<owner>`; `owner` participates in identity derivation.
- `pikg_file` must match `app.json.version`.
- Every required subpackage referenced by `pikg.json` must exist before `pikg build`.
- The installer requires a version increase to replace an existing package. Windows `npm run deploy:dev` runs `install-local-zone.ps1 -Dev` through the batch wrapper. Without `-SessionTokenFile`, an interactive terminal prompts for the Zone administrator username (default: the local owner name) and a hidden password through `scripts/zone-login.mjs`, which requests a 600-second sudo session token from the local verify-hub and writes it to a temporary file that is removed on exit. `-Dev` also accepts `-SessionTokenFile` for a Control Panel administrator user session (resolved as a `user` principal with `session-token-file` authentication); non-interactive runs without a token keep the implicit device identity or fail with the `-SessionTokenFile` hint. Under Windows PowerShell 5.1 the script switches the console output encoding to UTF-8 without BOM for the duration of the script (restoring it on exit) so CLI stdout JSON containing non-ASCII AppDoc text parses; the offline test stub `tests/packaging/zone_cli.py` reads and writes JSON as UTF-8. It calls `pack_dev`, targets the local gateway without `--policy local-developer`, rejects same-version content changes and downgrades, and checks final deployment digests.
- Channel builds share one temporary AppDoc between Vite and PIKG. Dev uses the node's `owner_did` or, if absent, its single-label BNS `zone_did`. App identities have separate vaults. The default build and local install still use the original metadata.
- `npm run publish:production` builds in an isolated production directory and publishes only that build through the installed BuckyOS CLI. The production profile or explicit `--zone` supplies the HTTPS host. The public Zone DID must match the production owner, and the CLI must report a user session. The CLI signs in separately for the identity check and for `app publish`, so a password session is prompted twice; the command prints a notice before the second sign-in. The command checks the shelf receipt and App DID separately. Failures use only fixed CLI error codes and known reason strings: sign-in, local/upload and same-version content conflicts report that nothing was published, while timeouts and unknown results keep the check-the-shelf warning. Raw CLI output and credentials are never echoed. It leaves offline packages intact and does not sign the archive or retry a remote write.

## Scope Paths
`dapp_meta/**`, `channels/**`, `scripts/pack-channel.mjs`, `scripts/publish-production.mjs`, `install-local-zone.*`, `package.json`, `package-lock.json`

## Verification
`python harness/scripts/test-run.py packaging all` runs PIKG doctor, checks node changes and invalid configuration, and verifies both packaged web identities against their AppDocs. On Windows it also runs the installer against an isolated control-panel stub.
