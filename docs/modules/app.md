# Module: app

- Level: project module
- Owner: `did:bns:wugren100`
- Current/Active Task: `001-password-vault`

## Responsibility
`app/` provides the static React UI, BuckyOS browser identity, per-record history and recycle bin, ZIP backup and restore, standalone item recovery, and master-password changes. `shared/vault/` provides the vault models, validation, cryptography, storage, sessions, error classification, bucket addressing, search, and password strength. `extension/` provides a Manifest V3 browser client for saving and filling passwords.

## Inputs
- BuckyOS browser SDK identity (`account` / `external` / `anonymous`, `restricted`) via `app/buckyos-client.ts`.
- Signed-in Zone `account` user id for the `secret_box` user bucket.
- User master password, item edits, backup files, and explicit overwrite/change confirmations.
- Vite environment and `base: './'` asset resolution.

## Outputs
- Built static assets in `web/dist/` (consumed by the `packaging` module).
- An unpacked Chrome and Edge extension in `extension/dist/`, with its own manifest and entry points.
- Vault bucket objects:
  - `current.json` points to the active generation. Its binding version supplies the precondition for concurrent writes and generation changes. The extension can read a name directory left by previous clients for compatible records.
  - `generations/<id>/keyring.json` contains the generation identity, salt, ordered KDF parameters, X25519 public key, and its SHA-256 fingerprint.
  - Each version of `generations/<id>/items/<uuid>.json` contains the public derivation parameters, a record version UUID, and an HPKE-wrapped record DEK. Version 2 password records put name, account, tag, type, full URL, favorite state and deletion state in authenticated plaintext metadata. The password and note remain AES-256-GCM encrypted. Article records keep the version 1 layout with separate encrypted summary and secret sections.
  - `staging/` holds short-lived records and pointers under the same Bucket permissions before an atomic binding operation.
- ZIP backup saved to a directory selected by the user. The archive contains `manifest.json` and one encrypted item record at `items/<item-id>.json` per item, including its exportable versions and trash state. Export requires a browser that can save to a user-selected directory.
- After unlock, the password workspace opens by default. The article workspace provides a searchable list with an inline reader and editor, and uses a list drawer on narrow screens. Article drafts live in the unlocked session until saved or locked.
- User-visible states: identity/login, setup/unlock/lock, list/detail/history/recycle bin, backup/import, password change, errors and progress.

## Dependencies
- Internal: `packaging` module consumes the build output.
- Both clients import `shared/vault/` and supply authorized BuckyOS Bucket clients for the same user bucket. The extension uses the existing HTTPS App session to establish its binding and refresh its short-lived token.
- External dependencies include the `buckyos` SDK, React, Vite, TypeScript, Web Crypto, `@noble/hashes` for Argon2id, and `@hpke/core` with `@hpke/dhkem-x25519` for record-key wrapping.

## Contracts
- `ensureBuckyOS()` initializes once and retries after failure.
- `loadIdentity()` returns the current identity without prompting; `signIn()` triggers SDK login.
- Only `account` identities may use the vault; anonymous/external identities never persist data.
- Locked extension listings use the current password record's binding metadata and read the record itself when the compact list fields exceed the Bucket metadata limit. Unlocked listings authenticate the new password metadata and decrypt version 1 summaries. Secret sections decrypt on demand. Each item change produces a new record version with its own random DEK.
- The master password goes through 600,000 iterations of PBKDF2-HMAC-SHA-256 followed by Argon2id. The final seed derives the generation's X25519 key pair. The unlock screen can recover a complete record JSON using its original master password and the parameters stored in the file.
- BuckyOS `bucket.batch` applies the active pointer version precondition and a record change in a single transaction. The extension verifies the active public-key fingerprint and seals a new record before the conditional write. Updating requires unlock and checks the displayed record version and its Bucket ETag. Retrying an unconfirmed write reuses the same sealed record and conditions.
- The extension automatically runs its content script on HTTPS pages allowed by the browser. Hints, saving, and toolbar filling are gated by browser access, the current binding, and the full HTTPS origin and document. Before committing a save it revalidates the Zone account and target document. Before disclosing a record it revalidates the active generation. Plaintext candidates and unlock keys are held in memory. The offscreen worker enforces an absolute unlock deadline.
- The extension parses credential fields separately for filling and saving. It uses current control values to infer password roles, Chromium's HTML username vocabulary and stored usernames to resolve ambiguous account fields, and trusted edits or recorded autofill values to select the value to save. When only password fields with ambiguous names qualify, the extension can offer manual saving. Explicit one-time-code and payment fields stay out of automatic recognition. Account suggestions prefer exact matches, then recently used records. Public-suffix matches use the list bundled with Chromium 158.0.8127.36 and require the user to select an account. The extension can fill an exact-origin record after a trusted interaction when the vault is unlocked and the login target is empty and still eligible. Previews in the suggestion panel show the account and a masked password. The content script tracks original form and field identities. The background worker correlates an attempt with navigation and read-only `webRequest` completion metadata from authorized HTTPS pages. A confirmed save can retain an empty username, and saved credentials use the original login frame's origin.
- Credential hints, saving, and filling support HTTPS subframes when the browser permits access to the frame and its ancestors. Credential matching uses the source frame's full origin. The toolbar groups recommended site accounts and other vault passwords. It can fill one selected editable field, with an explicit confirmation that identifies both origins for cross-origin choices. The field and its frame document must remain current. A fill remains bound to the original frame document across unlock. The page-world observer signals script changes without carrying field values across execution worlds.
- The account menu lists the preferred match first, sorts the remaining accounts by displayed username, and opens the bound vault from its password management action. Input staging waits for the vault's credential lookup before replacing a pending submission. Script navigation is associated by source document and destination evidence. A similar password-change form in the result document can confirm success when the submitted password fields are empty. A password change using inputs outside a form can confirm success when the page clears the new password field from the staged attempt.
- The extension can generate a password for an explicitly marked new-password field after the user selects the generation action. It holds an encrypted draft in memory. A confirmed new login can commit that draft. Existing records still require update confirmation, and a failed attempt does not publish the draft. A marked username from a linked form step can fill a missing submitted username within the same public-suffix credential realm. A recognized username in the password form takes precedence.
- The [Chromium rules](../architecture/chromium-password-manager.md) describe browser-native predictions, passkeys, protected suggested values, device verification, and browser password stores. The MV3 extension uses DOM fields, observable navigation events, and its bound vault. It writes a stored password into the page only after a trusted interaction with a valid target.
- ZIP export seals version 2 password records into version 1 encrypted copies, so the archive continues to protect the summary and URL. ZIP restore verifies the archive and backup password, re-encrypts each version with a generation derived from the target master password, and publishes the verified generation with a pointer precondition. Only then does it clean up the former generation.
- Master-password change verifies the current password, uses a fresh salt and key pair, and re-encrypts all accessible records and versions. It verifies them before the conditional pointer switch.
- The extension stores its last connection address, record usage timestamps, and new-login prompt preferences in browser-local storage. Usage timestamps are scoped by vault binding and record ID. Prompt preferences are scoped by vault binding and exact login origin. A site preference or three automatic dismissals for an account suppress its automatic new-login prompt. A confirmed attempt can still be opened from the toolbar when the vault has a credential to save or compare. The unlocked vault hides the manual save entry for exact duplicates. When successful login credentials match a related site's password, the unlocked vault can save an exact-origin copy through the same conditional write path. It revalidates the matching record and source before committing. Credentials and master-password material stay out of localStorage, IndexedDB, cookies, URLs, and logs.
- Browser launch regression tests cover setup and unlock entry points, storage failure, and identity isolation.

## Scope Paths
`app/**`, `shared/**`, `extension/**`, `vite.config.ts`, `tsconfig.json`

## Verification
`npm run build` typechecks and builds the Web App for PIKG. `npm run build:extension` typechecks and builds the independent browser extension. The extension's Zone session and browser site-data behavior depend on the configured Zone and browser. [Extension installation and setup](../../extension/README.md)
