import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import Fastify from "fastify";
import { SignJWT } from "jose";
import { build } from "esbuild";
import { chromium } from "playwright";
import sharp from "sharp";
import { reportRoutes, reportViewer, REPORT_VIEWER_CSP } from "../src/reports.js";
import { tempDir } from "./helpers.js";

const secret = "preview-test-secret".repeat(3);
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>旅行计划</title><style>body{margin:0;padding:32px;font:16px system-ui;background:#edf6f4;color:#173f37}main{max-width:680px;margin:auto}h1{font-size:36px}button{padding:12px 20px;border:0;border-radius:12px;background:#176b59;color:white;font:inherit}section{background:white;padding:24px;border-radius:20px;margin:24px 0}p{line-height:1.8}</style>
<body><main><p>WEEKEND · 周末计划</p><h1>给周末留一点自由</h1><p>一份可以随手调整的城市漫游计划。</p><section><h2>沿着河边慢慢走</h2><p>上午散步，午后咖啡，傍晚去看看日落。</p><button id="count">加入计划 · 0</button></section><p>单文件 HTML · 样式与交互直接预览</p></main>
<script>let count=0;document.querySelector('button').onclick=()=>document.querySelector('button').textContent='加入计划 · '+(++count);try{parent.document.body.dataset.escaped='yes'}catch{document.body.dataset.parentBlocked='yes'}try{localStorage.setItem('escape','yes')}catch{document.body.dataset.storageBlocked='yes'}</script></body></html>`;

async function fixture() {
  const app = Fastify();
  const image = await sharp({ create: { width: 80, height: 60, channels: 3, background: "#176b59" } }).png().toBuffer();
  const files: Record<string, { name: string; mime: string; body: Buffer }> = {
    html: { name: "weekend.HTML", mime: "application/octet-stream", body: Buffer.from(html) },
    image: { name: "picture.png", mime: "image/png", body: image },
    markdown: { name: "notes.md", mime: "text/markdown", body: Buffer.from("# Markdown 报告\n\n正文保持可读。") },
  };
  const contentRoute = reportRoutes.find(route => route.path === "/reports/:id/content")!;
  app.get<{ Params: { id: string }; Querystring: { ticket: string; download?: string } }>("/reports/:id/content", async (req, reply) => {
    return contentRoute.handler({ params: req.params, query: req.query, reply, s: { jwtSecret: secret },
      tx: { one: async (_sql: string, args: string[]) => args[1] === "owner" && files[args[0]] ? { title: "周末漫游", ...files[args[0]] } : null },
    } as any);
  });
  app.get("/reports/view/:id", (_req, reply) => reply.header("content-security-policy", REPORT_VIEWER_CSP).type("text/html").send(reportViewer));
  const ticket = (id: string, owner = "owner") => new SignJWT({ typ: "report-read", artifact: id }).setProtectedHeader({ alg: "HS256" }).setSubject(owner).setExpirationTime("5m").sign(new TextEncoder().encode(secret));
  return { app, ticket, image };
}

test("HTML preview keeps owner-scoped tickets and applies a sandbox even to old HTML attachments opened directly", async t => {
  const { app, ticket } = await fixture();
  t.after(() => app.close());
  const token = await ticket("html");
  const response = await app.inject(`/reports/html/content?ticket=${token}`);
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["content-type"]), /^text\/html/);
  assert.match(String(response.headers["content-security-policy"]), /sandbox allow-scripts;/);
  assert.ok(!String(response.headers["content-security-policy"]).includes("allow-same-origin"));
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.body, html);
  assert.equal((await app.inject("/reports/html/content?ticket=invalid")).statusCode, 401);
  assert.equal((await app.inject(`/reports/image/content?ticket=${token}`)).statusCode, 401);
  assert.equal((await app.inject(`/reports/html/content?ticket=${await ticket("html", "other")}`)).statusCode, 404);
  const download = await app.inject(`/reports/html/content?ticket=${token}&download=1`);
  assert.equal(download.body, html);
  assert.match(String(download.headers["content-disposition"]), /attachment;/);
});

test("browser previews images with the production CSP, runs isolated HTML, and hides/restores the toolbar on desktop and mobile", {
  skip: !process.env.PI_BOT_TEST_BROWSER, timeout: 60000,
}, async t => {
  const dir = tempDir();
  t.after(() => dir.cleanup());
  await build({ entryPoints: ["server/src/report-viewer.tsx"], outfile: join(dir.path, "viewer.js"), bundle: true, format: "esm", jsx: "automatic", loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" }, assetNames: "markdown-assets/[name]" });
  const { app, ticket } = await fixture();
  t.after(() => app.close());
  app.get("/reports/view/viewer.js", async (_req, reply) => reply.type("text/javascript").send(await readFile(join(dir.path, "viewer.js"))));
  app.get("/reports/view/viewer.css", async (_req, reply) => reply.type("text/css").send(await readFile(join(dir.path, "viewer.css"))));
  app.get<{ Params: { name: string } }>("/reports/view/markdown-assets/:name", async (req, reply) => {
    if (!/^[\w.-]+$/.test(req.params.name)) return reply.code(404).send();
    return reply.type("font/woff2").send(await readFile(join(dir.path, "markdown-assets", req.params.name)));
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ headless: true, channel: "chromium", ...(process.env.PI_BOT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PI_BOT_CHROMIUM_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${base}/reports/view/image#token=${await ticket("image")}`);
  await page.waitForFunction(() => document.querySelector("img")?.naturalWidth === 80);
  await page.getByRole("button", { name: "隐藏工具栏" }).click();
  assert.equal(await page.locator("header").isVisible(), false);
  assert.equal(await page.getByRole("img").isVisible(), true);
  await page.getByRole("button", { name: "显示工具栏" }).click();
  assert.equal(await page.getByRole("link", { name: "下载文件" }).isVisible(), true);

  await page.goto(`${base}/reports/view/html?keep=1#token=${await ticket("html")}`);
  const frame = page.frameLocator("#content iframe");
  await frame.getByRole("heading", { name: "给周末留一点自由" }).waitFor();
  await frame.getByRole("button", { name: "加入计划 · 0" }).click();
  assert.equal(await frame.getByRole("button", { name: "加入计划 · 1" }).count(), 1);
  assert.equal(await frame.locator("body").evaluate(body => getComputedStyle(body).backgroundColor), "rgb(237, 246, 244)");
  assert.equal(await frame.locator("body").getAttribute("data-parent-blocked"), "yes");
  assert.equal(await frame.locator("body").getAttribute("data-storage-blocked"), "yes");
  assert.equal(await page.locator("body").getAttribute("data-escaped"), null);
  assert.equal(await page.evaluate(() => location.hash), "");
  const downloadReady = page.waitForEvent("download");
  await page.getByRole("link", { name: "下载文件" }).click();
  const download = await downloadReady;
  assert.equal(download.suggestedFilename(), "weekend.HTML");
  assert.equal(await readFile((await download.path())!, "utf8"), html);
  if (process.env.PI_BOT_SCREENSHOT_DIR) {
    await mkdir(process.env.PI_BOT_SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: join(process.env.PI_BOT_SCREENSHOT_DIR, "html-desktop.png"), fullPage: true });
  }
  await page.getByRole("button", { name: "隐藏工具栏" }).click();
  assert.equal(new URL(page.url()).searchParams.get("keep"), "1");
  assert.equal(new URL(page.url()).searchParams.get("toolbar"), "0");
  assert.equal(await page.locator("#content iframe").evaluate(frame => Math.round(frame.getBoundingClientRect().height)), 900);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/reports/view/html?toolbar=0&keep=1#token=${await ticket("html")}`);
  await page.frameLocator("#content iframe").getByRole("heading", { name: "给周末留一点自由" }).waitFor();
  assert.equal(await page.locator("header").isVisible(), false);
  assert.equal(await page.locator("#content iframe").evaluate(frame => Math.round(frame.getBoundingClientRect().height)), 844);
  if (process.env.PI_BOT_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.PI_BOT_SCREENSHOT_DIR, "html-mobile-hidden.png"), fullPage: true });
  await page.getByRole("button", { name: "显示工具栏" }).click();
  assert.equal(await page.locator("header").isVisible(), true);
  assert.equal(new URL(page.url()).searchParams.get("toolbar"), null);
  await page.goto(`${base}/reports/view/markdown#token=${await ticket("markdown")}`);
  await page.getByRole("heading", { name: "Markdown 报告" }).waitFor();
  assert.deepEqual(errors, []);
});
