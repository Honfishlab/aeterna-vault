import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const archiveName = "synthetic-legacy-video.webm";
const jobId = "8b9a09c2-0e95-4e54-80be-5bbbba7d4fd9";
const transactionId = "L".repeat(43);
const passphrase = "Synthetic one-time Family Recovery passphrase";
const key = Buffer.alloc(32, 13);
const mediaIv = Buffer.alloc(12, 21);
const wrapIv = Buffer.alloc(12, 33);
const salt = Buffer.alloc(16, 25);
const createdAt = "2026-02-14T12:00:00.000Z";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function seal(plain: Buffer, fileKey: Buffer, iv: Buffer) {
  const cipher = createCipheriv("aes-256-gcm", fileKey, iv);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

async function syntheticVideo(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 48;
    const paint = canvas.getContext("2d")!;
    paint.fillStyle = "#342653";
    paint.fillRect(0, 0, canvas.width, canvas.height);
    const stream = canvas.captureStream(12);
    const writer = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks: Blob[] = [];
    writer.addEventListener("dataavailable", event => chunks.push(event.data));
    const done = new Promise<Blob>(resolve => writer.addEventListener("stop", () => resolve(new Blob(chunks)), { once: true }));
    writer.start();
    for (let frame = 0; frame < 16; frame++) {
      paint.fillStyle = frame % 2 ? "#342653" : "#516d8f";
      paint.fillRect(0, 0, canvas.width, canvas.height);
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    writer.stop();
    const data = await (await done).arrayBuffer();
    stream.getTracks().forEach(track => track.stop());
    return [...new Uint8Array(data)];
  });
  return Buffer.from(bytes);
}

test("enrolls the existing legacy video only after playback and an explicit owner action", async ({ page, browser, baseURL }) => {
  test.setTimeout(60_000);
  const original = await syntheticVideo(page);
  expect(original.length).toBeGreaterThan(100);
  const ciphertext = seal(original, key, mediaIv);
  const payloadHash = hash(ciphertext);
  const wrapped = seal(key, pbkdf2Sync(passphrase, salt, 310000, 32, "sha256"), wrapIv);
  const metadata = {
    schema: 2, algorithm: "AES-256-GCM", keyManagement: "envelope-v1", iterations: 310000,
    salt: salt.toString("base64"), iv: mediaIv.toString("base64"),
    keyWrap: { iv: wrapIv.toString("base64"), ciphertext: wrapped.toString("base64") },
  };
  let managed = false;
  let cachedReads = 0;
  let managedReads = 0;
  let publicReads = 0;
  const enrollments: unknown[] = [];
  async function routes(target: Page) {
    await target.route("**/api/arweave/archive/jobs", route => route.fulfill({ json: { jobs: [{
      id: jobId, name: archiveName, contentType: "video/webm", createdAt, status: "confirmed",
      transactionId, payloadHash, sizeBytes: ciphertext.length, encryptionMetadata: metadata,
      hasCachedArchiveCiphertext: true, canEnableManagedRecovery: !managed, hasManagedRecovery: managed,
    }] } }));
    await target.route("**/api/arweave/archive/cached-ciphertext/" + jobId, route => {
      expect(route.request().method()).toBe("GET");
      cachedReads++;
      return route.fulfill({ status: 200, contentType: "application/octet-stream", body: ciphertext });
    });
    await target.route("**/api/arweave/archive/enable-sign-in-recovery", route => {
      const input = route.request().postDataJSON();
      enrollments.push(input);
      expect(route.request().method()).toBe("POST");
      managed = true;
      return route.fulfill({ json: { enabled: true, managed: true, hasManagedRecovery: true } });
    });
    await target.route("**/api/arweave/archive/recovery-key", route => {
      expect(route.request().postDataJSON()).toEqual({ jobId });
      managedReads++;
      return route.fulfill({ json: { key: key.toString("base64url") } });
    });
    await target.route(/^https:\/\/(arweave|ardrive)\.net\//, route => {
      publicReads++;
      return route.abort();
    });
  }
  const cardFor = (target: Page) => target.locator("article").filter({
    has: target.getByRole("heading", { name: archiveName, exact: true }),
  });
  async function verifyPlaying(card: ReturnType<typeof cardFor>) {
    const media = card.locator("video");
    await expect(media).toBeVisible();
    await expect.poll(() => media.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
    const restored = await media.evaluate(async (video: HTMLVideoElement) => {
      const bytes = await (await fetch(video.currentSrc)).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return {
        length: bytes.byteLength, width: video.videoWidth,
        digest: [...digest].map(byte => byte.toString(16).padStart(2, "0")).join(""),
      };
    });
    expect(restored).toEqual({ length: original.length, width: 80, digest: hash(original) });
  }

  await routes(page);
  await page.goto("/family-recovery");
  const card = cardFor(page);
  await expect(card.locator("time")).toHaveAttribute("datetime", createdAt);
  await card.getByRole("button", { name: "Open archive " + archiveName, exact: true }).click();
  const passphraseInput = card.getByLabel("Vault passphrase", { exact: true });
  await passphraseInput.fill("Wrong synthetic passphrase");
  await card.getByRole("button", { name: "Open archive", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("original passphrase");
  await expect(card.locator("video")).toHaveCount(0);
  expect(enrollments).toHaveLength(0);

  await passphraseInput.fill(passphrase);
  await card.getByRole("button", { name: "Open archive", exact: true }).click();
  await expect(card.getByRole("link", { name: "Download video", exact: true })).toBeVisible();
  const enable = card.getByRole("button", { name: "Enable sign-in recovery", exact: true });
  await expect(enable).toHaveCount(0);
  await card.getByRole("button", { name: "Play " + archiveName, exact: true }).click();
  await verifyPlaying(card);
  await expect(enable).toBeVisible();
  expect(enrollments).toHaveLength(0);
  await enable.click();
  await expect(enable).toHaveCount(0);
  expect(enrollments).toEqual([{ jobId, fileKey: key.toString("base64url"), payloadHash }]);

  const fresh = await browser.newContext({ baseURL });
  try {
    const freshPage = await fresh.newPage();
    await routes(freshPage);
    await freshPage.goto("/family-recovery");
    const freshCard = cardFor(freshPage);
    await expect(freshCard.locator("time")).toHaveAttribute("datetime", createdAt);
    await freshCard.getByRole("button", { name: "Open archive " + archiveName, exact: true }).click();
    await expect(freshCard.locator("input[type=password]")).toHaveCount(0);
    await freshCard.getByRole("button", { name: "Open archive", exact: true }).click();
    await freshCard.getByRole("button", { name: "Play " + archiveName, exact: true }).click();
    await verifyPlaying(freshCard);
    expect(enrollments).toHaveLength(1);
    expect(managedReads).toBe(1);
    expect(cachedReads).toBe(3);
    expect(publicReads).toBe(0);
  } finally {
    await fresh.close();
  }
});

test("uses one passphrase to enroll only matching, verified older archives", async ({ page, browser, baseURL }) => {
  test.setTimeout(60_000);
  const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMSQAAAAASUVORK5CYII=", "base64");
  const video = await syntheticVideo(page);
  const managed = new Set<string>();
  const enrollmentRequests: unknown[] = [];
  const arweaveWrites: string[] = [];
  const candidatePages: Array<string | null> = [];
  const recoveryRequests: string[] = [];
  const fixtures = [
    ["photo.png", "image/png", photo, passphrase],
    ["video.webm", "video/webm", video, passphrase],
    ["different.png", "image/png", photo, "Another synthetic archive passphrase"],
    ["unavailable.png", "image/png", photo, passphrase],
    ["already-enabled.png", "image/png", photo, passphrase],
    ["direct.png", "image/png", photo, passphrase, "direct"],
    ["direct-different.png", "image/png", photo, "A separate synthetic archive passphrase", "direct"],
  ] as const;
  const files = fixtures.map(([name, contentType, original, phrase, format], index) => {
    const id = `8b9a09c2-0e95-4e54-80be-00000000000${index}`;
    const fileIv = Buffer.alloc(12, 80 + index);
    const fileWrapIv = Buffer.alloc(12, 92 + index);
    const fileSalt = Buffer.alloc(16, 40 + index);
    const passphraseKey = pbkdf2Sync(phrase, fileSalt, 310000, 32, "sha256");
    const fileKey = format === "direct" ? passphraseKey : Buffer.alloc(32, 58 + index);
    const encrypted = seal(original, fileKey, fileIv);
    const common = {
      algorithm: "AES-256-GCM", kdf: "PBKDF2-SHA256", iterations: 310000,
      salt: fileSalt.toString("base64"), iv: fileIv.toString("base64"),
    };
    const fileMetadata = format === "direct" ? common : {
      ...common, schema: 2, keyManagement: "envelope-v1",
      keyWrap: { iv: fileWrapIv.toString("base64"), ciphertext: seal(fileKey, passphraseKey, fileWrapIv).toString("base64") },
    };
    const record = {
      id, name: name as string, contentType: contentType as string, status: "confirmed", createdAt,
      transactionId: String.fromCharCode(65 + index).repeat(43), payloadHash: hash(encrypted),
      sizeBytes: encrypted.length, encryptionMetadata: fileMetadata, privateMediaId: `private-${index}`, hasPrivateThumbnail: true,
    };
    return { record, fileKey, encrypted, direct: format === "direct" };
  });
  managed.add(files[4].record.id);

  async function mockArchives(target: Page) {
    await target.route("**/api/arweave/archive/jobs", route => route.fulfill({ json: {
      jobs: files.map(({ record }) => ({
        ...record, hasManagedRecovery: managed.has(record.id), hasCachedArchiveCiphertext: managed.has(record.id),
      })),
    } }));
    await target.route(/\/api\/arweave\/archive\/legacy-recovery-candidates(?:\?.*)?$/, route => {
      const after = new URL(route.request().url()).searchParams.get("after");
      candidatePages.push(after);
      const candidates = files.map(({ record, direct }) => ({ ...record, hasCachedArchiveCiphertext: direct }))
        .filter(record => !managed.has(record.id) && (!after || record.id > after));
      const page = candidates.slice(0, 2);
      return route.fulfill({ json: { candidates: page, nextCursor: candidates.length > 2 ? page.at(-1)!.id : null } });
    });
    await target.route("**/api/media/**/thumbnail", route => route.fulfill({ contentType: "image/png", body: photo }));
    await target.route("**/api/arweave/archive/enable-sign-in-recovery", route => {
      const input = route.request().postDataJSON();
      enrollmentRequests.push(input);
      const item = files.find(({ record }) => record.id === input.jobId)!;
      expect(input).toEqual({
        jobId: item.record.id, payloadHash: item.record.payloadHash, fileKey: item.fileKey.toString("base64url"),
      });
      if (item.record.id === files[3].record.id) return route.fulfill({ status: 503, json: { error: "Unavailable." } });
      managed.add(item.record.id);
      return route.fulfill({ json: { success: true, hasManagedRecovery: true } });
    });
    await target.route("**/api/arweave/archive/cached-ciphertext/*", route => {
      const item = files.find(({ record }) => route.request().url().endsWith(record.id))!;
      expect(route.request().method()).toBe("GET");
      return route.fulfill({ contentType: "application/octet-stream", body: item.encrypted });
    });
    await target.route("**/api/arweave/archive/recovery-key", route => {
      const { jobId } = route.request().postDataJSON();
      recoveryRequests.push(jobId);
      expect(managed.has(jobId)).toBe(true);
      return route.fulfill({ json: { key: files.find(({ record }) => record.id === jobId)!.fileKey.toString("base64url") } });
    });
    await target.route(/\/api\/arweave\/archive\/(presign|complete|retry)(\?|$)|^https:\/\/(arweave|ardrive)\.net\//, route => {
      arweaveWrites.push(route.request().url());
      return route.abort();
    });
  }

  await mockArchives(page);
  await page.goto("/family-recovery");
  await page.getByRole("button", { name: "Enable sign-in recovery for older files", exact: true }).click();
  const batch = page.getByRole("region", { name: "Older archive recovery", exact: true });
  await batch.getByLabel("Vault passphrase", { exact: true }).fill(passphrase);
  expect(enrollmentRequests).toHaveLength(0);
  await batch.getByRole("button", { name: "Enable recovery for these files", exact: true }).click();
  await expect(batch.getByText(/3 enabled/)).toBeVisible();
  await expect(batch.getByText(/2 passphrase did not match/)).toBeVisible();
  await expect(batch.getByText(/1 could not be verified/)).toBeVisible();
  expect(enrollmentRequests).toHaveLength(4);
  expect(managed.has(files[2].record.id)).toBe(false);
  expect(managed.has(files[3].record.id)).toBe(false);
  expect(managed.has(files[6].record.id)).toBe(false);
  expect(candidatePages.slice(0, 2)).toEqual([null, files[1].record.id]);
  expect(arweaveWrites).toHaveLength(0);

  const fresh = await browser.newContext({ baseURL });
  try {
    const freshPage = await fresh.newPage();
    await mockArchives(freshPage);
    await freshPage.goto("/family-recovery");
    const offline = freshPage.getByRole("link", { name: "Open offline viewer" });
    await expect(offline).toHaveAttribute("href", "/aeterna-recovery.html");
    const recovered = [files[0], files[1], files[5]];
    for (const { record } of recovered) {
      const card = freshPage.locator("article").filter({ has: freshPage.getByRole("heading", { name: record.name, exact: true }) });
      await expect(card.getByAltText(`Thumbnail for ${record.name}`)).toHaveAttribute("src", `/api/media/${record.privateMediaId}/thumbnail`);
      await expect(card.locator("time")).toHaveAttribute("datetime", createdAt);
      await card.getByRole("button", { name: "Open Arweave copy", exact: true }).click();
      await expect(card.locator("input[type=password]")).toHaveCount(0);
      await card.getByRole("button", { name: "Open archive", exact: true }).click();
      if (record.contentType.startsWith("video/")) {
        await card.getByRole("button", { name: `Play ${record.name}`, exact: true }).click();
        await expect.poll(() => card.locator("video").evaluate((player: HTMLVideoElement) => player.currentTime)).toBeGreaterThan(0);
      } else {
        await expect.poll(() => card.getByAltText(record.name, { exact: true }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
      }
      await card.getByRole("button", { name: "Close archive", exact: true }).click();
    }
    expect(recoveryRequests).toEqual(recovered.map(({ record }) => record.id));
    expect(arweaveWrites).toHaveLength(0);
  } finally {
    await fresh.close();
  }
});
