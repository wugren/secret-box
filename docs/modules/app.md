# Module: app

- Level: project module
- Owner: `did:bns:wugren100`
- Current/Active Task: `001-password-vault`

## Responsibility
React UI, BuckyOS identity integration, zero-knowledge vault cryptography, bucket storage adapter, per-record history/recycle bin, encrypted backup export/import, and master-password change. The App is a static web payload; it has no server endpoint.

## Inputs
- BuckyOS browser SDK identity (`account` / `external` / `anonymous`, `restricted`) via `src/buckyos-client.ts`.
- Signed-in Zone `account` user id for the `secret_box` user bucket.
- User master password, item edits, backup files, and explicit overwrite/change confirmations.
- Vite environment and `base: './'` asset resolution.

## Outputs
- Built static assets in `web/dist/` (consumed by the `packaging` module).
- Encrypted bucket objects:
  - `current.json` pointer to the active generation.
  - `generations/<id>/keyring.json` with KDF parameters and KEK-wrapped DEK.
  - `generations/<id>/items/<uuid>.json` with separate summary/secret ciphertext and bucket version history.
- Encrypted backup JSON files downloaded by the user.
- User-visible states: identity/login, setup/unlock/lock, list/detail/history/recycle bin, backup/import, password change, errors and progress.

## Dependencies
- Internal: `packaging` module consumes the build output.
- External: `buckyos` SDK (identity + bucket client), `react`, `react-dom`, Vite, TypeScript, WebCrypto.

## Contracts
- `ensureBuckyOS()` initializes once and retries after failure.
- `loadIdentity()` returns the current identity without prompting; `signIn()` triggers SDK login.
- Only `account` identities may use the vault; anonymous/external identities never persist data.
- No aggregated entry index exists. Lists enumerate `items/` and decrypt only summary sections; secret sections decrypt on demand.
- Summary-only changes (favorite/tag/soft delete/restore) reuse the existing secret ciphertext.
- Every record write uses bucket version/etag conditions; deletion is soft by default with a recycle bin.
- Import validates checksum, backup password, and structures before writing; it writes a new generation, switches `current.json` atomically, then cleans up the old generation.
- Master-password change re-authenticates, generates a new salt/KEK/DEK, re-encrypts all records and versions into a new generation, verifies, switches the pointer, and cleans up.
- No plaintext or master-password material is written to localStorage, IndexedDB, cookies, URLs, or logs.
- No automated tests are maintained; verification is typecheck/build, `pikg doctor`, and independent static acceptance.

## Scope Paths
`src/**`, `index.html`, `vite.config.ts`, `tsconfig.json`

## Verification
`python harness/scripts/test-run.py app all` → `tsc --noEmit` and `npm run build` (build correctness only; no runtime tests).