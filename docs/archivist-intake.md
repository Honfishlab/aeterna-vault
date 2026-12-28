# Large family imports

The staging pilot uses a separate private R2 bucket. Set `ARCHIVIST_INTAKE_ENABLED=true` only on the deployment with that bucket. Set `APP_BASE_URL` to the exact public HTTPS origin of the Aeterna frontend. Set `INTAKE_R2_ACCOUNT_ID`, `INTAKE_R2_BUCKET`, `INTAKE_R2_ACCESS_KEY_ID`, and `INTAKE_R2_SECRET_ACCESS_KEY` with credentials restricted to the intake bucket. The bucket cannot match `R2_BUCKET_NAME`. Disable public access, allow the staging frontend origin to PUT, and expose ETag if needed for diagnostics.

Run `npm run db:migrate` before `npm run start` on the staging web service. Set a dedicated random `INTAKE_WORKER_SECRET` to launch the authenticated poller. Retain the poller to process saved collection deletions if you pause intake. Its processing endpoint accepts no input or job IDs.

Each account can have one open intake project. The project holds up to 100 GB (100 billion bytes) and 25,000 source files. The service records uploaded parts in R2 and issues expiring signatures for the exact expected part length. Sign in and reselect the same files after a device upload is interrupted. The processor runs without the browser.

For a full Google Photos library, choose Google Photos in Google Takeout, export once as ZIP, and import every downloaded ZIP part into one Aeterna project. Preserve their filenames. Prepare the albums after all parts have uploaded. Keep a copy of the source archives. Document analysis and photo caption suggestions have separate handling. Aeterna shares only selected reduced photo previews with Gemini, and only with explicit opt-in and configured private Gemini access.

A new project can receive files for 14 days. Review opens with a fresh 14-day window and can be extended once. Use a bucket lifecycle backstop of at least 60 days for finished objects and 14 days for incomplete multipart uploads. Scheduled cleanup operates only in the isolated bucket. An application restart can continue from stored checkpoints.

Review shows private album proposals, thumbnails, exact duplicates, and files needing attention. Intake jobs have no route to the archive signer. Use synthetic data for staging and compare the deployed Family Recovery viewer with the staging baseline.

Reviewers can choose whole albums and save a private collection. A save reserves space against the owner's current vault allowance in PostgreSQL. The worker streams originals into the operational vault bucket, checks their bytes against the reviewed SHA-256, and saves the previews. My Collections makes the result available after every selected file has passed verification. Interrupted saves can be retried, and temporary imports can be deleted after the save completes.

Collection originals use the private vault bucket's `saved-collections/` prefix. Keep this prefix outside temporary lifecycle rules. The owner can delete a saved collection separately to recover storage. Saving and deleting private collections do not submit archive jobs.

In My Collections, **Get Arweave quote** estimates the sum of direct Arweave transaction fees for the eligible originals across every album in the open saved collection. The quote uses the current public price by encrypted file size, including the AES-GCM tag. It groups collections with many distinct sizes into bands and uses each band's largest size for pricing. The display expires after five minutes and can be refreshed.

Receipt checks use the owner's existing confirmed transactions and verified original-file links. Unconfirmed submissions and possible older matches stay out of the estimated total. The ciphertext digest cannot identify an unencrypted original. Files without a verified receipt match may need a separate receipt review if an older row only has its filename or size. Duplicate copies, unavailable originals and items beyond the current direct upload limits are also omitted. Quote requests do not reserve a rate, sign transactions, or submit uploads.
