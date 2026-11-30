# Architecture Docs

Project-wide constraints and system shape for the BuckyOS Secret Box App.

## Runtime Shape
- Static web App hosted by the Zone gateway; there is no App server.
- Vite uses `app/` as the Web App root, bundles the imported `shared/` modules into `web/dist/`, and supplies that directory as the `web` subpackage of a PIKG.
- `extension/` is a separate unpacked Manifest V3 scaffold. It shares the repository's npm dependency management and has its own browser entry points.
- The browser SDK uses the AppDoc DID's raw hostname as its App ID. Desktop-provided sessions are read via `getCurrentIdentity()`; the manual sign-in action uses `login()`.
- Outside a Zone the SDK falls back to an anonymous identity; SSO requires installation and gateway hosting.

## Identity Contract
- App DID: `did:bns:<name>.<owner>` from `dapp_meta/app.json`.
- The installed App ID `<name>.<owner>.bns.did` is used for the SDK session target and the user's `secret_box` bucket.
- `owner` must match the installing Zone owner for local developer installs.
- Changing `owner` or `name` after installation changes App identity; existing App data does not follow.

## Build and Packaging Pipeline
1. `npm run build` runs `tsc --noEmit` and `vite build` into `web/dist/` (`base: './'`, `emptyOutDir: true`).
2. `buckyos pikg doctor` validates `dapp_meta/app.json`, `dapp_meta/pikg.json`, and the web payload.
3. `buckyos pikg build ./dapp_meta` produces `dapp_dist/` (APPDOC object, package metadata).
4. `buckyos pikg pack ./dapp_dist` produces `secret-box-<version>.pikg`; install with `buckyos app install ... --policy local-developer`.
5. Version upgrades increment `dapp_meta/app.json.version` and keep `dapp_meta/pikg.json.pikg_file` in sync.

## Constraints
- `web/dist/` and `dapp_dist/` are generated and git-ignored; only `dapp_meta/` is packaging source of truth.
- Keep `owner`/`did` consistent in `app.json`; the App DID is derived, not configured independently.
- The SDK version is pinned by `package.json` (`buckyos 0.7.208`).
- Local desktop testing uses Playwright with the system Chromium channel when page tests are introduced.

## Module Boundaries
- `app`: Web App (`app/`), vault core (`shared/vault/`), and browser extension scaffold (`extension/`). Client entry points own their runtime and authorization.
- `packaging`: AppDoc, PIKG config, and packaging commands (`dapp_meta/`).

Repo-local rules decide any additional architecture documents; the default Harness scaffold requires no fixed document set.
