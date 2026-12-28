import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { expect, test } from "@playwright/test";
import { png } from "../staging/intake-fixtures.mjs";

const mib = 1024 * 1024;
const partSize = 2 * mib;
const transaction = "r".repeat(43);
const archiveName = "large-recovery-fixture.png";
const passphrase = "Synthetic family recovery test";
const primary = "https://arweave.net/raw/" + transaction;
const fallback = "https://ardrive.net/" + transaction;
const original = Buffer.concat([png(), Buffer.alloc(8 * mib, 42)]);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const salt = Buffer.alloc(16, 1);
const iv = Buffer.alloc(12, 2);
const cipher = createCipheriv("aes-256-gcm", pbkdf2Sync(passphrase, salt, 310000, 32, "sha256"), iv);
const encrypted = Buffer.concat([cipher.update(original), cipher.final(), cipher.getAuthTag()]);

test("opens a large archive with verified ranges and retries a rejected range on the second gateway", async ({ page }) => {
  await page.route("**/api/arweave/archive/jobs", route => route.fulfill({
    json: { jobs: [{
      id: "synthetic-recovery-archive", name: archiveName, status: "confirmed", contentType: "image/png",
      createdAt: "2026-01-01T12:00:00.000Z", transactionId: transaction, payloadHash: digest(encrypted),
      sizeBytes: encrypted.length, encryptionMetadata: { salt: salt.toString("base64"), iv: iv.toString("base64") },
    }] },
  }));
  const served: { gateway: string; start: number; end: number }[] = [];
  for (const gateway of [primary, fallback]) {
    await page.route(gateway, async route => {
      const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d+)$/);
      if (!range) {
        await route.fulfill({ status: 502, headers: { "Access-Control-Allow-Origin": "*" } });
        return;
      }
      const [start, end] = range.slice(1).map(Number);
      served.push({ gateway, start, end });
      const badRange = gateway === primary && start === partSize;
      await route.fulfill({
        status: 206,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers": "Content-Range",
          "Content-Range": `bytes ${badRange ? start - 1 : start}-${end}/${encrypted.length}`,
        },
        body: encrypted.subarray(start, end + 1),
      });
    });
  }

  await page.goto("/family-recovery");
  const card = page.locator("article").filter({ has: page.getByRole("heading", { name: archiveName, exact: true }) });
  const date = card.locator("time");
  await expect(date).toHaveAttribute("datetime", "2026-01-01T12:00:00.000Z");
  await card.getByRole("button", { name: "Open archive " + archiveName }).click();
  await card.getByLabel("Vault passphrase", { exact: true }).fill(passphrase);
  await card.getByRole("button", { name: "Open archive", exact: true }).click();
  const reopened = card.getByRole("img", { name: archiveName, exact: true });
  await expect(reopened).toBeVisible();
  const recovered = await reopened.evaluate(async image => {
    const bytes = await (await fetch((image as HTMLImageElement).src)).arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return { length: bytes.byteLength, hash: [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("") };
  });
  expect(recovered).toEqual({ length: original.length, hash: digest(original) });
  expect(served.filter(part => part.gateway === fallback)).toEqual([{ gateway: fallback, start: partSize, end: 2 * partSize - 1 }]);
  const primaryParts = served.filter(part => part.gateway === primary).sort((left, right) => left.start - right.start);
  expect(primaryParts.map(({ start, end }) => [start, end])).toEqual(
    Array.from({ length: Math.ceil(encrypted.length / partSize) }, (_, part) => [
      part * partSize, Math.min((part + 1) * partSize, encrypted.length) - 1,
    ]),
  );
});
