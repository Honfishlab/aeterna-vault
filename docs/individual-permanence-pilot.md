# Individual permanence pilot

Aeterna helps an individual preserve their digital memories on Arweave with a one-time approval and no recurring Arweave storage bill. The pilot uses three actions: **Add files**, **Review your archive**, and **Open or recover your archive**. Folder drops and Takeout imports use private temporary storage for upload, sorting, and review. The pilot keeps the current metadata grouping, exact duplicate detection, and optional basic captions.

## Delivery

Once a permanent copy is confirmed, **Permanent delivery** shows the Arweave transaction, receipt download, and a check against the original ciphertext digest. The verified count covers receipts that can be matched to the saved originals by their full source digest. A file still waiting for approval, submission, or confirmation does not count as permanent.

The owner can save three files from the same delivery:

- A full encrypted `.aeterna` recovery kit containing the exact confirmed Arweave ciphertext. It opens locally without internet.
- A small encrypted Arweave recovery file containing the transaction references and file keys. The standalone viewer uses the internet to retrieve the verified ciphertext directly from Arweave.
- The standalone HTML viewer. Save the separate recovery key somewhere the owner can retrieve it without their Aeterna account.

The two recovery files are encrypted with the same new key generated in the user's browser. The app checks the signed ciphertext, authenticates its encryption, and matches the restored original digest before saving the offline kit. The viewer also verifies the archive and original file during recovery. Aeterna's sign-in recovery remains available for convenience. Earlier `AETERNA1` files continue to open with their original key.

## Release gates

1. **Preserve a large home video.** The current production signer is still limited to below 100 MiB per source file. Run the [large-file rehearsal](permanent-large-video.md), integrate the multipart approval and checkpoint design, and exercise the real flow in staging before doing a separately approved mainnet test. Count a multipart file as finished only after its manifest and all parts verify.
2. **Prove independence on a second device.** Disconnect the second device from the network and open the full kit using only the viewer, saved kit, and key. Verify a photo and play or restore a video. Separately test the smaller recovery file on an internet-connected device without an Aeterna session.
3. **Check production account recovery.** Verify a real test email, accepted trusted-contact invitation, and approval on the production origin with dedicated test recipients. The contact authorizes an account recovery request and receives no file access. Repeat with an expired or revoked request.
4. **Limit pilot staging retention.** Give the new pilot staging objects isolated prefixes. Start the 14-day expiry backstop for those prefixes and clean up completed projects once confirmed receipts and recovery delivery are recorded. Keep unfinished uploads and exports recoverable until the pilot deadline. Test multipart-abort and cleanup policies in staging before applying them to production. Existing private originals, previously delivered assets, and active approved archive jobs are outside these cleanup rules.
5. **Measure the one-time service.** A current quote and explicit approval are required before an Arweave submission. Customer payment is not provided by the existing wallet-funded approval route. Measure the actual network fee per GB, peak temporary bytes, and which proposed albums the user keeps. Track how quickly the user understands what is permanent and how to reopen it. Rehearse the unpaid flow on synthetic data while the one-time customer payment process is being established.

Run with three to five individual testers. All participants should independently reopen their full kit. The first launch milestone is a genuine mixed intake with a large home video, an approved one-time payment, confirmed permanent receipts, and independent recovery on a second device.
