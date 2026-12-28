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
