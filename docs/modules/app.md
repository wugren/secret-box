# Module: app

- Level: project module
- Owner: `did:bns:wugren100`
- Current/Active Task: `001-password-vault`

## Responsibility
The static Web App provides the React UI, BuckyOS identity integration, client-side vault cryptography, per-record history and recycle bin, ZIP backup and restore, standalone item recovery, and master-password changes.

## Inputs
- BuckyOS browser SDK identity (`account` / `external` / `anonymous`, `restricted`) via `src/buckyos-client.ts`.
- Signed-in Zone `account` user id for the `secret_box` user bucket.
- User master password, item edits, backup files, and explicit overwrite/change confirmations.
- Vite environment and `base: './'` asset resolution.

## Outputs
- Built static assets in `web/dist/` (consumed by the `packaging` module).
- Encrypted bucket objects:
  - `current.json` points to the active generation. Its Bucket binding version supplies the precondition for concurrent writes and generation changes.
  - `generations/<id>/keyring.json` contains the generation identity, salt, ordered KDF parameters, X25519 public key, and its SHA-256 fingerprint.
  - Each version of `generations/<id>/items/<uuid>.json` contains the same public derivation parameters, a record version UUID, an HPKE-wrapped record DEK, and separate AES-256-GCM summary and secret ciphertext.
  - `staging/` holds short-lived encrypted data or a public pointer before an atomic binding operation.
- ZIP backup saved to a directory selected by the user. The archive contains `manifest.json` and one encrypted item record at `items/<item-id>.json` per item, including its exportable versions and trash state. Export requires a browser that can save to a user-selected directory.
- After unlock, the password workspace opens by default. The article workspace provides a searchable list with an inline reader and editor, and uses a list drawer on narrow screens. Article drafts live in the unlocked session until saved or locked.
- User-visible states: identity/login, setup/unlock/lock, list/detail/history/recycle bin, backup/import, password change, errors and progress.

## Dependencies
- Internal: `packaging` module consumes the build output.
- External dependencies include the `buckyos` SDK, React, Vite, TypeScript, Web Crypto, `@noble/hashes` for Argon2id, and `@hpke/core` with `@hpke/dhkem-x25519` for record-key wrapping.

## Contracts
- `ensureBuckyOS()` initializes once and retries after failure.
- `loadIdentity()` returns the current identity without prompting; `signIn()` triggers SDK login.
- Only `account` identities may use the vault; anonymous/external identities never persist data.
- Listings enumerate `items/` and decrypt summaries. Secret sections decrypt on demand. Each change produces a new record version with its own random DEK.
- The master password goes through 600,000 iterations of PBKDF2-HMAC-SHA-256 followed by Argon2id. The final seed derives the generation's X25519 key pair. The unlock screen can recover a complete record JSON using its original master password and the parameters stored in the file.
- BuckyOS `bucket.batch` applies the active pointer version precondition and a record change in a single transaction. The locked browser-extension workflow depends on a separate platform capability.
- ZIP restore verifies the archive and backup password, re-encrypts each version with a generation derived from the target master password, and publishes the verified generation with a pointer precondition. Only then does it clean up the former generation.
- Master-password change verifies the current password, uses a fresh salt and key pair, and re-encrypts all accessible records and versions. It verifies them before the conditional pointer switch.
- No plaintext or master-password material is written to localStorage, IndexedDB, cookies, URLs, or logs.
- No automated tests are maintained; verification is typecheck/build, `pikg doctor`, and independent static acceptance.

## Scope Paths
`src/**`, `index.html`, `vite.config.ts`, `tsconfig.json`

## Verification
`python harness/scripts/test-run.py app all` → `tsc --noEmit` and `npm run build` (build correctness only; no runtime tests).
