const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CHALLENGE_DIR = process.env.MANUAL_CHALLENGE_DIR || path.resolve(__dirname, "../data/manual-challenges");
const ACTION_TIMEOUT_MS = Math.max(60_000, Number.parseInt(process.env.MANUAL_CHALLENGE_TIMEOUT_MS || "900000", 10) || 900000);
const SCREENSHOT_INTERVAL_MS = 1500;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeId(id) {
  return /^[A-Za-z0-9_-]+$/.test(String(id || ""));
}

function challengePath(id) {
  return path.join(CHALLENGE_DIR, String(id));
}

function writeJSON(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function createChallenge({ fbId, username, label }) {
  fs.mkdirSync(CHALLENGE_DIR, { recursive: true, mode: 0o700 });
  const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const dir = challengePath(id);
  fs.mkdirSync(dir, { mode: 0o700 });
  const meta = {
    id,
    fbId: String(fbId),
    username: String(username),
    label: String(label),
    pid: process.pid,
    status: "waiting",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeJSON(path.join(dir, "challenge.json"), meta);
  return { id, dir, meta };
}

function updateChallenge(id, patch) {
  const file = path.join(challengePath(id), "challenge.json");
  const meta = readJSON(file);
  if (!meta) return null;
  const next = { ...meta, ...patch, updatedAt: new Date().toISOString() };
  writeJSON(file, next);
  return next;
}

function readAction(id) {
  const file = path.join(challengePath(id), "action.json");
  const action = readJSON(file);
  if (action) fs.rmSync(file, { force: true });
  return action;
}

function validCoordinate(value) {
  return Number.isFinite(value) && value >= 0 && value <= 4096;
}

function validAction(action) {
  if (!action || !["click", "drag", "cancel"].includes(action.type)) return false;
  if (action.type === "cancel") return true;
  if (action.type === "click") return validCoordinate(action.x) && validCoordinate(action.y);
  return [action.x1, action.y1, action.x2, action.y2].every(validCoordinate);
}

async function takeScreenshot(page, id) {
  try {
    await page.screenshot({ path: path.join(challengePath(id), "screenshot.png"), type: "png" });
  } catch {}
}

async function applyAction(page, action) {
  if (action.type === "click") {
    await page.mouse.click(action.x, action.y);
    return;
  }
  if (action.type === "drag") {
    const duration = Math.min(Math.max(Number(action.duration) || 700, 100), 3000);
    await page.mouse.move(action.x1, action.y1);
    await page.mouse.down();
    await page.mouse.move(action.x2, action.y2, { steps: 12 });
    await sleep(duration);
    await page.mouse.up();
  }
}

async function waitForManualChallenge({ page, account, label, isComplete }) {
  const challenge = createChallenge({ fbId: account.fb_id, username: account.username, label });
  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  let lastScreenshot = 0;
  console.log(`  [${account.username}] Manual verification waiting: ${challenge.id}`);

  try {
    while (Date.now() < deadline) {
      if (await isComplete()) {
        updateChallenge(challenge.id, { status: "passed" });
        return true;
      }
      if (Date.now() - lastScreenshot >= SCREENSHOT_INTERVAL_MS) {
        await takeScreenshot(page, challenge.id);
        lastScreenshot = Date.now();
        updateChallenge(challenge.id, { status: "waiting" });
      }
      const action = readAction(challenge.id);
      if (action) {
        if (!validAction(action)) {
          updateChallenge(challenge.id, { status: "error", error: "Invalid manual action" });
          continue;
        }
        if (action.type === "cancel") {
          updateChallenge(challenge.id, { status: "cancelled" });
          return false;
        }
        await applyAction(page, action);
        await takeScreenshot(page, challenge.id);
        updateChallenge(challenge.id, { status: "action_sent" });
        if (await isComplete()) {
          updateChallenge(challenge.id, { status: "passed" });
          return true;
        }
      }
      await sleep(300);
    }
    updateChallenge(challenge.id, { status: "expired", error: "Manual verification timed out" });
    return false;
  } catch (error) {
    updateChallenge(challenge.id, { status: "error", error: error.message });
    return false;
  }
}

function listChallenges() {
  try {
    return fs.readdirSync(CHALLENGE_DIR).map(id => {
      if (!safeId(id)) return null;
      return readJSON(path.join(challengePath(id), "challenge.json"));
    }).filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  } catch {
    return [];
  }
}

function writeAction(id, action) {
  if (!safeId(id) || !validAction(action)) return false;
  const dir = challengePath(id);
  if (!fs.existsSync(path.join(dir, "challenge.json"))) return false;
  writeJSON(path.join(dir, "action.json"), action);
  return true;
}

function screenshotFile(id) {
  return safeId(id) ? path.join(challengePath(id), "screenshot.png") : null;
}

module.exports = {
  ACTION_TIMEOUT_MS,
  CHALLENGE_DIR,
  listChallenges,
  screenshotFile,
  writeAction,
  waitForManualChallenge,
  validAction,
};
