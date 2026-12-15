# Aeterna Vault

Aeterna Vault is a standalone Vinext/React application with a PostgreSQL-backed account and vault API. Browser IndexedDB remains available as an offline fallback.

Production: https://aeterna-vault-zawj.onrender.com

## Quality checks

Pull requests and pushes to `main` run TypeScript validation, authentication
unit tests, the Playwright browser suite, and a production build. Run the same
gate locally with `npm run check`.

## AI Archivist

Open `/#archivist` to start a Family Emergency Binder. Drop PDFs, document photos, or text files into the browser. Text extraction, English OCR, duplicate checks, and filing suggestions run on the device. Review insurance, property records, and emergency contacts, then download the printable index and encrypted recovery package. PDF suggestions inspect up to three pages, with OCR available on the first two pages. Unreadable scans can be filed manually. See [the concierge pilot guide](docs/FAMILY_BINDER_PILOT.md) for the handoff and pilot measures.

Signed-in families can save a private encrypted binder copy up to 100 MB and retrieve it under Saved family binders. The account stores the encrypted package and basic storage metadata. The browser keeps the original filenames, titles, dates, and recovery key out of the upload. The printable index is readable and should be kept private. Family Emergency Binders stay on the private storage and offline recovery path.

For photos, choose **Family photos and videos** or a story project. Add local files or choose a stored vault album. The browser builds a gallery of 24 tiles per page, excludes exact duplicates by default within each part, groups similar photos for comparison, and suggests labels from available JPEG capture dates, filenames and folders. Open a tile to enlarge it, change its caption, or move through the photos. Approval includes selected files across every page of the current part.

Larger local selections open in numbered parts of up to 500 files and 500 MB each. Keep the tab open while working through them. Each part has a separate archive and recovery key. Save both before continuing to the next part. Aeterna reuses captions from exact matches in earlier parts of the same selection. Individual files and existing vault albums must fit in a single part.

Select **Automatically caption my photos** before adding files or start captioning selected photos during review. With this permission, the browser sends batches of up to six reduced JPEG previews (640 pixels on the longest side) through Aeterna to Gemini. The browser omits filenames and embedded metadata. Anything visible in a preview can still be seen by Gemini. The Archivist leaves existing descriptions and manual edits in place. You can stop, retry missing captions, or approve without waiting by stopping first. Photos that the browser cannot preview can still be included and labeled manually. Emergency binder documents stay outside this captioning flow.

Approve the selection to download an encrypted `.aeterna` archive and `aeterna-recovery.html`. Keep the recovery key separately. To verify a handoff, open the viewer on another device, select the package, enter the key, and restore an item. The viewer uses Web Crypto, verifies the restored file's SHA-256 hash, and works offline. The inventory and printable storybook downloads contain readable personal details. Store those separately or only distribute them as intended.

Signed-in customers can explicitly queue a permanent encrypted media package up to 100 MB. Wait for confirmation, then retain the receipt with its Arweave raw-data and fallback gateway links. The package works with the downloaded offline viewer and recovery key. Standard vault viewing copies use the existing private R2 delivery path. Arweave album-name tags are disabled for new transactions. Previously submitted metadata remains on the network.

Apply migration `021_arweave_worker_checkpoint` before enabling the archive worker. Configure `ARWEAVE_MAX_FEE_WINSTON` as a positive per-transaction maximum on the web service. An unset cap blocks signing. Use `ARWEAVE_WORKER_JOB_ID` to pin a staging worker to a single synthetic job and disable collection publishing there. A signed transaction is saved before any upload attempt. Retries reuse its identity, and the receipt becomes recoverable after both gateways return matching bytes. Jobs already in flight under the previous worker are marked for reconciliation if they lack a checkpoint.

Migration `020_archivist_orders` enables quote requests and status tracking. Set `ARCHIVIST_STAFF_EMAILS` to a comma-separated list of verified Aeterna account emails to enable the staff queue. Staff can add an optional Stripe Payment Link to a quote and record payment after checking the provider. The workflow does not automatically reconcile payments, invoice renewals, or grant vault access to staff.

## Local setup

1. Run `npm install`.
2. Copy `.env.example` to `.env.local` and set `DATABASE_URL`.
3. Run `npm run db:migrate`.
4. Run `npm run dev`.

## Authentication and storage

Email registration uses PBKDF2-SHA-256 password hashes with per-user salts. Login sessions use random opaque tokens stored only as SHA-256 hashes in PostgreSQL and sent in secure, HTTP-only, same-site cookies. Each authenticated user has an isolated vault snapshot. Server writes require a same-origin request.

The Web3, JWK, and heir-access panels are prototype integrations and must not be treated as authenticated accounts until their signature/token verification endpoints are implemented.

## License

Copyright (c) 2026 Honfishlab. All rights reserved. See `LICENSE.md`.

## Production

Set `DATABASE_URL` in the deployment environment and run `npm run db:migrate` against that database before enabling registration. `GEMINI_API_KEY` is optional; the core vault does not require AI Studio or Gemini.
## Cloudflare R2 media storage

Create a private R2 bucket named `aeterna-vault-media`, then create an Object Read & Write R2 API token scoped only to that bucket. Add `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` to the Render web service environment.

In the bucket Settings page, add the CORS policy from `r2-cors.json`. Keep public bucket access disabled. The app issues ten-minute presigned PUT URLs, verifies each uploaded object, and serves media only through authenticated same-origin endpoints.

After adding the variables, run a Render Blueprint sync or manual deploy. The pre-deploy migration creates the `media_objects` ownership table.

## Google Drive media import

Create a Google Cloud OAuth 2.0 Web application and enable the Google Drive API. Add this production redirect URI:

`https://aeterna-vault-zawj.onrender.com/api/integrations/google/callback`

Configure these Render environment variables:

- `APP_BASE_URL=https://aeterna-vault-zawj.onrender.com`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `MEDIA_PROVIDER_TOKEN_KEY` — a private random value of at least 32 characters

The integration requests read-only Drive access. OAuth tokens are AES-GCM encrypted in PostgreSQL, selected images and videos are copied server-side into private R2 storage, and repeated imports reuse the existing vault object.

## Background imports and Google Photos

Enable the Google Photos Picker API in the same Google Cloud project and add `https://www.googleapis.com/auth/photospicker.mediaitems.readonly` to the consent screen Data Access scopes. Existing users must disconnect and reconnect Google once to grant this additional scope.

Set the same private `IMPORT_WORKER_SECRET` value on both the `aeterna-vault` web service and `aeterna-vault-import-worker`. The worker claims PostgreSQL jobs, streams provider downloads into multipart R2 uploads, reports byte progress, and retries failures up to three times.


### Video import pipeline

Google Photos and Google Drive videos are imported by the background worker rather than through the browser:

1. The selected provider item creates a PostgreSQL import job.
2. The worker downloads the original through the provider's authenticated API.
3. Large files are uploaded to private R2 in 8 MB multipart chunks.
4. Each confirmed R2 part, byte offset, and ETag is checkpointed in PostgreSQL.
5. Interrupted jobs resume from the last confirmed byte when the provider supports HTTP range requests.
6. The worker stores a separate video poster image in R2 and records available source metadata.
7. The app serves both the video and poster through authenticated `/api/media/...` endpoints.

Imports support files up to 100 MB so every accepted original can continue through browser encryption and permanent Arweave storage. The progress panel shows transferred bytes, estimated time remaining, cancellation, retry, and the saved resume position. Completed entries retain original size, width, height, duration, capture time, and source provider when supplied by Google.

For local uploads, Aeterna stages the browser-encrypted permanent original first. The returned archive receipt is the durable handoff: the Arweave worker can submit, retry, verify, and confirm it after the browser closes. The private R2 viewing copy is uploaded second and linked to that archive job. Activity & Archive Status provides downloadable JSON receipts containing the ciphertext hash and eventual transaction reference.

The `006_video_metadata_and_resumable_imports` migration adds the metadata, thumbnail, and multipart-checkpoint columns. Render applies it through the existing `npm run db:migrate` pre-deploy command. Multipart checkpoints and pending media are retained for 24 hours so deployments and temporary provider failures can recover.

### Deployment verification

After a Render deployment:

1. Confirm the pre-deploy log reports `Applied 006_video_metadata_and_resumable_imports` or that it is already applied.
2. Confirm both the web service and `aeterna-vault-import-worker` are live.
3. Import a Google Photos video larger than 8 MB and verify byte progress advances.
4. Open the resulting album card and confirm its stored poster appears.
5. Open the full-screen viewer and confirm playback, seeking, and range requests work.

Videos imported before migration `006` remain playable. Re-selecting an older Google video can backfill its stored poster and source metadata without duplicating the R2 original.


### Video processing, posters, and history

Migration `007_media_processing_variants` adds an asynchronous media-processing queue. Imported originals remain available while bundled FFmpeg creates an H.264/AAC MP4 playback copy and 320, 640, and 1280 pixel JPEG posters. The private media endpoint automatically serves the compatible playback copy when ready and accepts `?size=small`, `medium`, or `large` for poster requests.

Album covers are selected from the existing Edit Album panel by marking an album item as the lead photo. Video items use their generated poster, so they can also serve as custom album covers.

Import History is available from the main navigation or `/#imports`. It lists transfers, resumptions, failures, provider source, byte size, and video-processing state. The page refreshes automatically while work is active.

Run the automated browser tests with:

`npm run test:e2e`

The Playwright suite mocks provider history responses and verifies completed, processing, filtering, and failure states without accessing a real Google account or production vault.


### Account security and recovery operations

Set `RESEND_API_KEY` and `EMAIL_FROM` on the web service to enable verification and password-reset delivery. Set `IMPORT_EMAIL_NOTIFICATIONS=true` to email users when a long-running video transfer completes and playback optimization begins. Tokens are single-use, stored only as SHA-256 hashes, and expire after 24 hours for verification or one hour for password recovery. Login, registration, and recovery endpoints use database-backed IP rate limits.

Storage is enforced before direct uploads and again inside the cloud-import worker. Existing accounts default to the `starter` plan with a 5 GB allowance; administrators may update `users.plan_code` and `users.storage_quota_bytes` after a billing entitlement change.

Operational recovery checklist:

1. Keep Render PostgreSQL point-in-time recovery enabled and record its retention window.
2. Enable Cloudflare R2 object versioning or replication and define lifecycle rules separately from the application recycle bin.
3. Test a PostgreSQL restore and a representative R2 media recovery quarterly.
4. Rotate session, provider-token, import-worker, OAuth, R2, and email secrets after staff changes or suspected exposure.
5. Export and review `audit_events` for account deletion, password changes, session revocation, provider changes, and import-session actions.
