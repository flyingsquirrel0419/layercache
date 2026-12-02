import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = process.env.DEMO_ORIGIN ?? "http://localhost:4173";
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : {}),
});
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.stack));
    const response = await page.goto(`${origin}/demo`);
    assert.equal(response.status(), 200);
    const button = page.getByRole("button", { name: "Run 100 requests" });
    await button.focus();
    await page.keyboard.press("Enter");
    const checkCounts = async () => {
      await page.getByRole("status").filter({ hasText: "100 of 100 requests completed with Layercache. 99 origin calls avoided." }).waitFor();
      assert.equal(await page.locator('[data-count="baseline"]').textContent(), "100");
      assert.equal(await page.locator('[data-count="guarded"]').textContent(), "1");
    };
    await checkCounts();
    await page.getByRole("button", { name: "Run again" }).click();
    await checkCounts();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    assert.equal(new URL(await page.getByRole("link", { name: "Explore the code playground" }).evaluate((a) => a.href)).pathname, "/playground");
    console.log(`Stampede demo at ${width}px: 100 vs 1 origin calls on both runs`);
    await page.close();
  }
} finally {
  await browser.close();
}
