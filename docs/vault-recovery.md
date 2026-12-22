# Vault recovery operations

Passkeys use the origin configured in `APP_BASE_URL`. Keep the production origin stable so people can keep using the passkeys they enrolled there. Existing password sign-in remains available.

## Recovery email

Set `RESEND_API_KEY` and `EMAIL_FROM` on the web service to enable recovery links and trusted-contact invitations. The sender address must be verified with the provider. Test with a dedicated account and contact before relying on email recovery. A contact must accept their invitation before Aeterna asks them to approve a vault recovery.

## Managed archive recovery

Set `AETERNA_ARCHIVE_RECOVERY_KEYS` on the web service only. It is a secret JSON object with an `active` key label and a `keys` object that maps labels to base64url-encoded 32-byte secrets. Preserve old keys when rotating. The current label is used for new uploads. The stored label on each wrapped file key identifies the secret needed to recover it.

Users can save new files with managed recovery or choose an independent passphrase. The standalone offline collection viewer continues to open `.aeterna` packages. Publishing an independent viewer only includes copies that can be opened without the Aeterna key service.

Migration `023_vault_recovery` adds a nullable field to existing archive records. It does not issue Arweave transactions or backfill archive keys. Test new recovery with synthetic data before enabling it in a new environment.
