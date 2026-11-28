// Renders web/icons/icon.svg to the PNG sizes iOS and the manifest need (run once when the icon changes).
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
import { readFileSync } from "node:fs";
const svg = readFileSync(new URL("../web/icons/icon.svg", import.meta.url), "utf8");
const browser = await chromium.launch();
for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await page.setContent(`<html><body style="margin:0">${svg.replace(/rx="\d+"/, "rx=\"0\"").replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`); // full-bleed: iOS rounds corners itself
  await page.screenshot({ path: new URL(`../web/icons/${name}`, import.meta.url).pathname, omitBackground: false });
  await page.close();
}
await browser.close();
console.log("icons written");
