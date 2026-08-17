import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const root = "/work";
const url = "http://127.0.0.1:4173";
const proofDir = path.join(root, "proof");

await fs.mkdir(proofDir, { recursive: true });

const browser = await chromium.launch({
  args: ["--no-sandbox"],
});

async function captureScreens() {
  const page = await browser.newPage({
    viewport: { width: 1600, height: 900 },
    deviceScaleFactor: 1,
  });

  page.on("pageerror", (error) => {
    throw error;
  });

  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(proofDir, "title.png") });

  await page.evaluate(() => {
    window.__carom.reset({ seed: 11 });
    window.__carom.startMatch("versus");
    window.__carom.serve();
    window.__carom.setPaddle("left", { cy: 645, vy: 0 });
    window.__carom.setPaddle("right", { cy: 645, vy: 0 });
    window.__carom.setObstacleClock(0);
    window.__carom.setBall(0, { x: 430, y: 645, vx: 860, vy: 0, spin: 180 });
    window.__carom.step(42);
  });
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(proofDir, "gameplay.png") });

  await page.evaluate(() => {
    window.__carom.reset({ seed: 13 });
    window.__carom.startMatch("versus");
    window.__carom.setScore(10, 9);
    window.__carom.serve();
    window.__carom.setPaddle("left", { cy: 360, vy: 0 });
    window.__carom.setPaddle("right", { cy: 360, vy: 0 });
    window.__carom.setBall(0, { x: 1276, y: 360, vx: 900, vy: 0, spin: 0 });
    window.__carom.step(2);
  });
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(proofDir, "game-over.png") });

  await page.close();
}

async function captureVideo() {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 900 },
    deviceScaleFactor: 1,
    recordVideo: { dir: proofDir, size: { width: 1600, height: 900 } },
  });
  const page = await context.newPage();

  page.on("pageerror", (error) => {
    throw error;
  });

  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.__carom.reset({ seed: 17 });
    window.__carom.startMatch("versus");
    window.__carom.serve();
    window.__carom.setPaddle("left", { cy: 665, vy: 0 });
    window.__carom.setPaddle("right", { cy: 665, vy: 0 });
    window.__carom.setObstacleClock(0);
    window.__carom.setBall(0, { x: 220, y: 665, vx: 900, vy: 0, spin: 90 });
    window.__carom.setAutoStep(true);
  });
  await page.waitForTimeout(5200);
  await context.close();

  const files = await fs.readdir(proofDir);
  const webm = files
    .filter((file) => file.endsWith(".webm"))
    .map((file) => path.join(proofDir, file))
    .sort();
  if (webm.length === 0) {
    throw new Error("No recorded video found");
  }
  const latest = webm[webm.length - 1];
  const target = path.join(proofDir, "rally.webm");
  if (latest !== target) {
    await fs.rm(target, { force: true });
    await fs.rename(latest, target);
  }
}

await captureScreens();
await captureVideo();
await browser.close();
