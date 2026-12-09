const assert = require("assert");
const fs = require("fs");
const path = require("path");

const settings = new Map();
const sentMessages = [];
const db = require("../src/db");
const messenger = require("../src/messenger");

db.getSystemSetting = async (key, def = "") => (settings.has(key) ? settings.get(key) : def);
db.saveSystemSetting = async (key, value) => { settings.set(key, value); };
db.logInteraction = async () => {};
db.getAllUsers = async () => [{ fb_id: "123456", username: "sv01", password_enc: "enc" }];
db.getUser = async (fbId) => (fbId === "123456" ? { fb_id: "123456", username: "sv01" } : null);
db.getScrapedData = async () => ({});
db.clearScrapedPage = async () => { throw new Error("clearScrapedPage must not run when scraper is stopped"); };
messenger.sendTextMessage = async (fbId, text) => { sentMessages.push({ fbId, text }); };
messenger.sendTypingAction = async () => {};

const { runScraper } = require("../src/cron");
const { main: runScrapeCli } = require("../src/scrape");
const botRouter = require("../src/botRouter");

(async () => {
  // 1. Default running -> stopped blocks cron.runScraper even while bot_status is running
  settings.set("bot_status", "running");
  settings.set("scraper_status", "stopped");
  assert.strictEqual(await runScraper({ source: "test" }), false, "cron.runScraper must skip when scraper_status=stopped");

  // 2. scrape.js main() exits early when scraper_status=stopped
  await runScrapeCli();

  // 3. botRouter /sync and /testpage must refuse cleanly when scraper_status=stopped
  await botRouter.handleMessage("123456", "/sync");
  await botRouter.handleMessage("123456", "/testpage điểm");
  assert.strictEqual(sentMessages.length, 2, "botRouter must reply to /sync and /testpage when scraper is stopped");
  assert.match(sentMessages[0].text, /tạm tắt/);
  assert.match(sentMessages[1].text, /tạm tắt/);

  // 4. Static checks on admin UI and server toggle endpoint
  const html = fs.readFileSync(path.resolve(__dirname, "../public/admin.html"), "utf8");
  const server = fs.readFileSync(path.resolve(__dirname, "../src/server.js"), "utf8");
  assert.ok(html.includes('id="btn-scraper-status"') && html.includes('toggleScraper()'), "admin.html must expose scraper toggle button");
  assert.ok(server.includes('/api/admin/toggle-scraper') && server.includes('scraperStatus'), "server.js must expose toggle-scraper and scraperStatus");

  console.log("Scraper toggle tests passed OK!");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
