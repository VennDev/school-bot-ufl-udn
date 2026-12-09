require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const { chromium } = require("playwright");
if (!global.crypto) {
  global.crypto = require("crypto").webcrypto || require("crypto");
}
const fs = require("fs");
const path = require("path");
const { BASE, PAGES, hasUsableData } = require("./pages");
const { socksUrl, rotateIP, startTorInstance, startMultipleTor, stopAllTor } = require("./tor");
const db = require("./db");
const crypto = require("./crypto");
const messenger = require("./messenger");
const { checkAndNotify } = require("./changeDetector");
const { mergeGradeSnapshots, isLikelyGradeBaselineExpansion, isLikelyGradeSnapshotShrink } = require("./scrapeMerge");
const { withSchoolScrapeLock, acquireFullScrapeLock } = require("./scrapeLock");
const syncProgress = require("./syncProgress");

let progressRunId = null;
let releaseFullScrapeLock = null;
const BATCH_SIZE = 8; // Scrape all 8 pages in one login session to prevent duplicate logins
const DELAY = 800; // Reduce delay to speed up scraping
const MAX_RETRIES = 20;
const BACKOFF_BASE = 30000;
function computeMaxParallel(totalAccounts) {
  if (process.env.SCRAPER_MAX_PARALLEL) {
    return Math.max(1, Number.parseInt(process.env.SCRAPER_MAX_PARALLEL, 10) || 1);
  }
  // One-vCPU servers handle two Tor/Playwright workers more reliably than three.
  return Math.min(2, Math.max(1, Math.floor((totalAccounts || 0) / 15)));
}
const PAGE_TIMEOUT_MS = Math.max(30000, Number.parseInt(process.env.SCRAPER_PAGE_TIMEOUT_MS || "120000", 10) || 120000);
const LOGIN_TIMEOUT_MS = Math.max(5000, Number.parseInt(process.env.SCRAPER_LOGIN_TIMEOUT_MS || "30000", 10) || 30000);
const MAX_LOGIN_FAILURES = Math.max(1, Number.parseInt(process.env.SCRAPER_MAX_LOGIN_FAILURES || "3", 10) || 3);
const MAX_HUMAN_VERIFICATION_RETRIES = Math.max(1, Number.parseInt(process.env.SCRAPER_MAX_HUMAN_VERIFICATION_RETRIES || "3", 10) || 3);
const BROWSER_CLOSED_RE = /(?:Target page|context or browser has been closed|Browser has been closed|Target closed|Browser closed)/i;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
]);

function isLoginSuccessUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return /\/(?:SinhVien|Dashboard)(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

function isLoginFailureUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return /\/DangNhap\/Login(?:SinhVien)?$/i.test(url.pathname) && url.searchParams.has("Message");
  } catch {
    return false;
  }
}

function isLoginOutcomeUrl(value) {
  return isLoginSuccessUrl(value) || isLoginFailureUrl(value);
}

function isHumanVerificationPage(page) {
  return page.title().then(title => /human verification|security verification|captcha/i.test(title)).catch(() => false);
}

async function isLoginFormReady(page) {
  return await page.locator("#UserName").count() > 0 && await page.locator("#Password").count() > 0;
}

async function waitForLoginForm(page, timeout) {
  try {
    await page.waitForFunction(() => document.title !== "Human verification" && document.querySelector("#UserName") && document.querySelector("#Password"), null, { timeout });
    return true;
  } catch {
    return isLoginFormReady(page);
  }
}

async function loadResult(account) {
  const row = await db.getScrapedData(account.fb_id);
  if (!row) return {};
  return {
    canhBao: row.canh_bao ? JSON.parse(row.canh_bao) : null,
    thongTinSV: row.thong_tin_sv ? JSON.parse(row.thong_tin_sv) : null,
    ketQuaHocTap: row.ket_qua_hoc_tap ? JSON.parse(row.ket_qua_hoc_tap) : null,
    diemRenLuyen: row.diem_ren_luyen ? JSON.parse(row.diem_ren_luyen) : null,
    lichThi: row.lich_thi ? JSON.parse(row.lich_thi) : null,
    hocBongKTKL: row.hoc_bong_ktkl ? JSON.parse(row.hoc_bong_ktkl) : null,
    lichHoc: row.lich_hoc ? JSON.parse(row.lich_hoc) : null,
    hocPhi: row.hoc_phi ? JSON.parse(row.hoc_phi) : null,
    chuyenNganhChinh: row.chuyen_nganh_chinh ? JSON.parse(row.chuyen_nganh_chinh) : null,
    chuyenNganh2: row.chuyen_nganh_2 ? JSON.parse(row.chuyen_nganh_2) : null,
    soSanhChuyenNganh: row.so_sanh_chuyen_nganh ? JSON.parse(row.so_sanh_chuyen_nganh) : null,
  };
}

async function saveResult(account, result, baselineOldData, runNotify = false, options = {}) {
  // baselineOldData: original snapshot before any scraping this session.
  // Prevents partial-save pollution: if scrape runs multiple batches,
  // every checkAndNotify compares against the same original baseline,
  // not against the intermediate DB state (which may have nulls for
  // not-yet-scraped categories, suppressing notifications as "first sync").
  const oldData = baselineOldData !== undefined ? baselineOldData : await loadResult(account);
  
  await db.saveScrapedData(account.fb_id, {
    canh_bao: result.canhBao,
    thong_tin_sv: result.thongTinSV,
    ket_qua_hoc_tap: result.ketQuaHocTap,
    diem_ren_luyen: result.diemRenLuyen,
    lich_thi: result.lichThi,
    hoc_bong_ktkl: result.hocBongKTKL,
    lich_hoc: result.lichHoc,
    hoc_phi: result.hocPhi,
    chuyen_nganh_chinh: result.chuyenNganhChinh,
    chuyen_nganh_2: result.chuyenNganh2,
    so_sanh_chuyen_nganh: result.soSanhChuyenNganh,
  });

  if (runNotify) {
    const settings = await db.getSettings(account.fb_id);
    if (options.suppressGradeAlerts) settings.notify_gpa = 0;
    await checkAndNotify(account.fb_id, oldData, result, settings);
  }
}

async function scrapeBatch(account, pages, torProxy, silent = false, notifyLoginFailure = false) {
  // Race Direct IP vs Tor — first to login wins. Loser gets closed.
  // ponytail: if >2 proxy types needed, refactor to generic raceWithCleanup helper.
  let fastBrowser = null;
  let fastPage = null;
  let fastProxyUsed = null;

  const activeBrowsers = [];
  let raceSettled = false; // guard against late-arriving loser leaking browser

  const tryLogin = async (proxyServer, label) => {
    const launchOpts = {
      headless: true,
      args: [
        "--disable-dev-shm-usage",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--js-flags=--max-old-space-size=512",
        "--renderer-process-limit=2",
      ],
      timeout: LOGIN_TIMEOUT_MS,
    };
    if (proxyServer) launchOpts.proxy = { server: proxyServer };

    let browser;
    try {
      browser = await chromium.launch(launchOpts);
      // If race already settled, close immediately — don't leak
      if (raceSettled) {
        await browser.close().catch(() => {});
        throw new Error(`RACE_SETTLED: ${label} arrived after winner`);
      }
      activeBrowsers.push(browser);
    } catch (e) {
      if (e.message.startsWith("RACE_SETTLED")) throw e;
      console.error(`  [${account.username}] Failed to launch browser for ${label}:`, e.message);
      throw e;
    }

    const context = await browser.newContext({ userAgent: USER_AGENT, ignoreHTTPSErrors: true });
    const page = await context.newPage();

    try {
      console.log(`  [${account.username}] Attempting login via ${label}...`);
      let deadline = Date.now() + LOGIN_TIMEOUT_MS;
      const remaining = () => Math.max(1, deadline - Date.now());
      const response = await page.goto(`${BASE}/DangNhap/LoginSinhVien`, { waitUntil: "domcontentloaded", timeout: remaining() });
      if (response && response.status() >= 400) {
        throw new Error(`HTTP_${response.status()}`);
      }
      if (await isHumanVerificationPage(page)) {
        console.log(`  [${account.username}] Waiting for WAF verification...`);
        if (!await waitForLoginForm(page, remaining())) throw new Error("HUMAN_VERIFICATION_REQUIRED");
        // WAF consumed login wait budget; give normal form submission a fresh budget.
        deadline = Date.now() + LOGIN_TIMEOUT_MS;
      }
      // LoginSinhVien already fixes role to Sinh viên; no role selector exists on this page.
      await page.waitForSelector("#UserName", { timeout: remaining() });
      await page.waitForSelector("#Password", { timeout: remaining() });
      if (!await isLoginFormReady(page)) throw new Error("LOGIN_FORM_NOT_FOUND");
      await page.fill("#UserName", account.username, { timeout: remaining() });
      await page.fill("#Password", account.password, { timeout: remaining() });
      const submit = page.locator('button[type="submit"]');
      await submit.waitFor({ state: "visible", timeout: remaining() });
      await submit.click({ timeout: remaining() });
      // Portal redirects invalid credentials to /DangNhap/LoginSinhVien?Message=...;
      // waiting only for /SinhVien makes each bad login consume full timeout.
      await page.waitForURL(url => isLoginOutcomeUrl(url), { timeout: remaining() });
      if (!isLoginSuccessUrl(page.url())) throw new Error("INVALID_CREDENTIALS");

      return { browser, page, label };
    } catch (e) {
      // Losing login race gets ERR_ABORTED when winner cleanup closes its browser.
      // Not a school-server failure; keep logs quiet and let Promise.any ignore loser.
      if (!raceSettled && !e.message.includes("ERR_ABORTED")) {
        console.error(`  [${account.username}] Error inside ${label}:`, e.message);
      }
      await browser.close().catch(() => {});
      const idx = activeBrowsers.indexOf(browser);
      if (idx !== -1) activeBrowsers.splice(idx, 1);
      throw e;
    }
  };

  try {
    if (progressRunId) syncProgress.loginStarted(progressRunId, account.fb_id);
    let rejectCredentialFailure;
    const credentialFailure = new Promise((_, reject) => {
      rejectCredentialFailure = reject;
    });
    const loginPromises = [];
    if (torProxy) {
      loginPromises.push(tryLogin(torProxy, "Tor Proxy").catch((error) => {
        if (error.message === "INVALID_CREDENTIALS") rejectCredentialFailure(error);
        throw error;
      }));
    } else {
      loginPromises.push(tryLogin(null, "Direct IP").catch((error) => {
        if (error.message === "INVALID_CREDENTIALS") rejectCredentialFailure(error);
        throw error;
      }));
    }

    // Invalid credentials are definitive. Do not wait for a dead Tor race
    // connection to hit its 25s timeout before telling user.
    const winner = await Promise.race([Promise.any(loginPromises), credentialFailure]);
    raceSettled = true;
    fastBrowser = winner.browser;
    fastPage = winner.page;
    fastProxyUsed = winner.label;
    console.log(`  [${account.username}] Winner connection: ${fastProxyUsed}`);
    if (progressRunId) syncProgress.loginSucceeded(progressRunId, account.fb_id, fastProxyUsed);

    // Close losing browsers immediately (those that made it into activeBrowsers before race settled)
    await Promise.all(
      activeBrowsers
        .filter((b) => b !== fastBrowser)
        .map((b) => b.close().catch(() => {}))
    );
  } catch (e) {
    raceSettled = true;
    const loginDetails = e.errors?.map((error) => error.message).join(" | ") || e.message;
    console.error(`  [${account.username}] Both connections failed to login:`, loginDetails);
    // Close any remaining browser instances on total failure
    await Promise.all(activeBrowsers.map((b) => b.close().catch(() => {})));
    
    const invalidCredentials = e.message === "INVALID_CREDENTIALS" || e.errors?.some(error => error.message === "INVALID_CREDENTIALS");
    const humanVerification = e.message === "HUMAN_VERIFICATION_REQUIRED" || e.errors?.some(error => error.message === "HUMAN_VERIFICATION_REQUIRED");
    if (progressRunId) syncProgress.accountAttempt(progressRunId, account.fb_id, 0, `Đăng nhập thất bại: ${loginDetails.split(" | ")[0]}`);
    if (invalidCredentials) {
      await db.deleteUser(account.fb_id);
      await messenger.sendButtons(account.fb_id, "[X] Đăng nhập thất bại: Tài khoản hoặc mật khẩu cổng sinh viên không chính xác (hoặc bạn vừa đổi mật khẩu). Tài khoản đã được gỡ để tránh lỗi hệ thống. Nhấn nút bên dưới để đăng nhập lại:", [
        {
          type: "postback",
          title: "Đăng nhập lại",
          payload: "LOGIN_POSTBACK"
        }
      ]).catch(err => console.error(`  [${account.username}] Failed to send login failure button:`, err.message));
    } else if (!silent && !humanVerification) {
      await db.deleteUser(account.fb_id);
      await messenger.sendButtons(account.fb_id, "[X] Đăng nhập thất bại. Mã sinh viên hoặc mật khẩu cổng sinh viên không chính xác. Nhấn nút bên dưới để thử đăng nhập lại:", [
        {
          type: "postback",
          title: "Đăng nhập lại",
          payload: "LOGIN_POSTBACK"
        }
      ]).catch(err => console.error(`  [${account.username}] Failed to send login failure button:`, err.message));
    }
    return { scraped: {}, blocked: true, loginFailed: true, loginError: humanVerification ? "HUMAN_VERIFICATION_REQUIRED" : loginDetails.split(" | ")[0], invalidCredentials };
  }

  const scraped = {};
  let blocked = false;

  try {
    if (!silent) {
      await messenger.sendTextMessage(account.fb_id, `[✓] Đăng nhập thành công qua kết nối [${fastProxyUsed}]! Đang tiến hành tải dữ liệu học tập...`);
    }
 
    for (const p of pages) {
      if (progressRunId) syncProgress.pageStarted(progressRunId, account.fb_id, p.key);
      await sleep(DELAY);
      try {
        await fastPage.goto(p.url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await fastPage.waitForLoadState("networkidle").catch(() => {});

        // Run page-specific setup (e.g. iterate semester/year dropdowns) before extracting
        if (typeof p.setup === "function") {
          await withTimeout(p.setup(fastPage), PAGE_TIMEOUT_MS, `${p.key} setup`);
        }

        const pageData = fastPage._collectedData !== undefined
          ? fastPage._collectedData
          : await withTimeout(fastPage.evaluate(p.extract), PAGE_TIMEOUT_MS, `${p.key} evaluate`);
        delete fastPage._collectedData;
        if (!hasUsableData(p.key, pageData)) {
          console.warn(`  [${account.username}] ${p.key}: EMPTY_DATA validation failed. Extracted raw:`, JSON.stringify(pageData));
          throw new Error("EMPTY_DATA");
        }
        scraped[p.key] = pageData;
        if (progressRunId) syncProgress.pageFinished(progressRunId, account.fb_id, p.key);
        console.log(`  [${account.username}] ${p.key}: OK`);
        if (!silent) {
          await messenger.sendTextMessage(account.fb_id, `[+] Tải thành công danh mục: ${p.key === "canhBao" ? "Cảnh báo học vụ" : 
                           p.key === "thongTinSV" ? "Hồ sơ sinh viên" : 
                           p.key === "ketQuaHocTap" ? "Điểm học tập" : 
                           p.key === "diemRenLuyen" ? "Điểm rèn luyện" : 
                           p.key === "lichThi" ? "Lịch thi" : 
                           p.key === "hocBongKTKL" ? "Học bổng & Khen thưởng" : 
                           p.key === "lichHoc" ? "Lịch học" :
                           p.key === "chuyenNganhChinh" ? "Chuyên ngành chính" :
                           p.key === "chuyenNganh2" ? "Chuyên ngành 2" :
                           p.key === "soSanhChuyenNganh" ? "So sánh chuyên ngành" : "Học phí"}`);
        }
      } catch (e) {
        const msg = e.message || "";
        if (progressRunId) syncProgress.pageFailed(progressRunId, account.fb_id, p.key, msg.split("\n")[0] || e.name || "Unknown error");
        if (BROWSER_CLOSED_RE.test(msg) || msg.includes("timed out after") || msg.includes("HTTP2_PROTOCOL_ERROR") || msg.includes("ERR_CONNECTION") || msg.includes("ERR_EMPTY_RESPONSE")) {
          blocked = true;
          console.log(`  [${account.username}] ${p.key}: BLOCKED (${BROWSER_CLOSED_RE.test(msg) ? "browser closed" : msg.includes("timed out after") ? "timeout" : msg.split("\n")[0]})`);
          break;
        }
        console.error(`  [${account.username}] ${p.key}: FAIL: ${msg.split("\n")[0] || e.name || "Unknown error"}`);
      }
    }

    if (!blocked) {
      try { await fastPage.goto(`${BASE}/DangNhap/Signout`, { timeout: 10000 }); } catch {}
    }
  } catch (e) {
    const msg = e.message || "";
    if (BROWSER_CLOSED_RE.test(msg) || msg.includes("timed out after") || msg.includes("HTTP2_PROTOCOL_ERROR") || msg.includes("ERR_CONNECTION") || msg.includes("ERR_EMPTY_RESPONSE")) {
      blocked = true;
    }
    console.log(`  [${account.username}] Session error: ${msg.split("\n")[0]}`);
    if (!silent) {
      await messenger.sendTextMessage(account.fb_id, `[X] Lỗi kết nối khi lấy dữ liệu: ${msg.split("\n")[0]}`);
    }
  } finally {
    if (fastBrowser) await fastBrowser.close().catch(() => {});
  }

  return { scraped, blocked };
}

async function scrapeAccountUnlocked(account, torIdx, useTor, silent = false, notifyLoginFailure = false) {
  if (progressRunId) syncProgress.accountStart(progressRunId, account.fb_id);
  let result = await loadResult(account);
  // Snapshot original DB state ONCE before any scraping.
  // All change-detection calls compare against this baseline,
  // so multi-batch retries don't suppress notifications via
  // intermediate null fields ("first sync" guard false-positive).
  const baselineOldData = await loadResult(account);
  // Always re-scrape all pages so change-detection works on every cron run.
  // Previously skipped when pending.length === 0, meaning completed accounts
  // never got grade/exam/tuition updates after initial sync.
  let pending = PAGES;

  console.log(`[${account.username}] Refreshing all ${pending.length} pages (tor-${torIdx})`);
  let attempt = 0;
  let consecutiveFails = 0;
  let loginFailures = 0;
  let humanVerificationFailures = 0;
  let lastLoginError = null;
  const syncedThisRun = new Set();
  let suspectGradeSnapshot = false;
  const proxy = useTor ? socksUrl(torIdx) : null;
  const accountTimeoutMs = Number.parseInt(process.env.SCRAPER_ACCOUNT_TIMEOUT_MS || "0", 10) || 0;
  const deadline = accountTimeoutMs > 0 ? Date.now() + accountTimeoutMs : 0;

  while (pending.length > 0 && attempt < MAX_RETRIES && (deadline === 0 || Date.now() < deadline)) {
    const batch = pending.slice(0, BATCH_SIZE);
    attempt++;
    if (progressRunId) syncProgress.accountAttempt(progressRunId, account.fb_id, attempt, `Lần thử ${attempt}/${MAX_RETRIES}`);
    console.log(`\n  [${account.username}] Attempt ${attempt}/${MAX_RETRIES}: ${batch.map((p) => p.key).join(", ")}`);

    const { scraped, blocked, loginFailed, loginError, invalidCredentials } = await scrapeBatch(account, batch, proxy, silent, notifyLoginFailure);
    if (loginError) lastLoginError = loginError;
    
    // Invalid credentials are definitive: do not retry 20 times or spam logs.
    if (invalidCredentials) {
      console.log(`  [${account.username}] INVALID_CREDENTIALS — aborting, no retry.`);
      await db.deleteUser(account.fb_id);
      if (progressRunId) syncProgress.accountFinished(progressRunId, account.fb_id, "failed", "Sai mã sinh viên hoặc mật khẩu (hoặc đã đổi mật khẩu)");
      return result;
    }

    // Check if user still exists in database. If not (e.g. login failed and user was deleted), exit retry loop immediately.
    const userExists = await db.getUser(account.fb_id);
    if (!userExists) {
      console.log(`  [${account.username}] User deleted due to invalid credentials. Aborting scrape loop.`);
      if (progressRunId) syncProgress.accountFinished(progressRunId, account.fb_id, "failed", "Tài khoản đã bị xóa sau khi đăng nhập thất bại");
      return result;
    }

    const gotNew = Object.keys(scraped).length > 0;
    if (loginFailed) {
      if (loginError === "HUMAN_VERIFICATION_REQUIRED") {
        humanVerificationFailures++;
        if (humanVerificationFailures >= MAX_HUMAN_VERIFICATION_RETRIES) {
          console.log(`  [${account.username}] Human verification failed ${humanVerificationFailures} times; deferring account to next run.`);
          break;
        }
        console.log(`  [${account.username}] Human verification failed ${humanVerificationFailures}/${MAX_HUMAN_VERIFICATION_RETRIES}; retrying after Tor rotation.`);
      } else {
        loginFailures++;
        if (loginFailures >= MAX_LOGIN_FAILURES) {
          console.log(`  [${account.username}] Login failed ${loginFailures} times; deferring account to next run.`);
          break;
        }
      }
    } else if (gotNew) {
      loginFailures = 0;
      humanVerificationFailures = 0;
    }
    let gradeSnapshotShrankThisAttempt = false;
    for (const [key, value] of Object.entries(scraped)) {
      if (key === "ketQuaHocTap") {
        result.ketQuaHocTap = mergeGradeSnapshots(result.ketQuaHocTap || baselineOldData.ketQuaHocTap, value);
        // After merging with baseline, check if merged result still shrank versus baseline
        if (isLikelyGradeSnapshotShrink(baselineOldData.ketQuaHocTap, result.ketQuaHocTap)) {
          gradeSnapshotShrankThisAttempt = true;
          suspectGradeSnapshot = true;
          console.warn(`  [${account.username}] ketQuaHocTap snapshot shrank versus baseline; retrying before marking sync complete.`);
        }
      } else {
        result[key] = value;
      }
      if (key !== "ketQuaHocTap" || !gradeSnapshotShrankThisAttempt) syncedThisRun.add(key);
    }
    if (!gradeSnapshotShrankThisAttempt && scraped.ketQuaHocTap) {
      suspectGradeSnapshot = false;
      syncedThisRun.add("ketQuaHocTap");
    }
    await saveResult(account, result, baselineOldData, false);

    // Old DB values do not count as a successful scrape this run.
    pending = PAGES.filter((p) => !syncedThisRun.has(p.key));
    if (suspectGradeSnapshot && !pending.some(p => p.key === "ketQuaHocTap")) {
      pending.push(PAGES.find(p => p.key === "ketQuaHocTap"));
    }
    console.log(`  [${account.username}] Progress: ${syncedThisRun.size}/${PAGES.length}`);

    if (!pending.length) break;

    if (blocked || !gotNew) {
      consecutiveFails++;
      const wait = BACKOFF_BASE * Math.min(consecutiveFails, 4);

      if (useTor) {
        console.log(`  [${account.username}] Blocked — rotating tor-${torIdx}...`);
        const rotated = await rotateIP(torIdx);
        if (!rotated) {
          console.log(`  [${account.username}] Waiting ${wait / 1000}s...`);
          await sleep(wait);
        }
      } else {
        console.log(`  [${account.username}] Blocked — waiting ${wait / 1000}s...`);
        await sleep(wait);
      }
    } else {
      consecutiveFails = 0;
      if (useTor) {
        await rotateIP(torIdx);
      } else {
        await sleep(30000);
      }
    }
  }

  if (pending.length > 0) {
    console.log(`  [${account.username}] INCOMPLETE after ${attempt} attempts`);
    console.log(`  Missing: ${pending.map((p) => p.key).join(", ")}`);
    if (!silent) {
      await messenger.sendTextMessage(account.fb_id, "[!] Quá trình đồng bộ dữ liệu chưa hoàn tất. Một số mục có thể đã thất bại do lỗi kết nối mạng. Bạn có thể gõ /login để thử đồng bộ lại phần còn thiếu.");
    }
  }

  // Trigger change detection only after complete sync. Incomplete snapshots
  // must not produce false alerts from partial semester data.
  if (!pending.length) {
    const suppressGradeAlerts = isLikelyGradeBaselineExpansion(
      baselineOldData.ketQuaHocTap,
      result.ketQuaHocTap,
    );
    if (suppressGradeAlerts) {
      console.log(`  [${account.username}] Grade snapshot expanded materially; saving complete baseline without grade alerts.`);
    }
    await saveResult(account, result, baselineOldData, true, { suppressGradeAlerts });
  }

  if (progressRunId) {
    syncProgress.accountFinished(
      progressRunId,
      account.fb_id,
      pending.length ? "incomplete" : "complete",
      pending.length ? (lastLoginError || `Thiếu: ${pending.map(p => p.label).join(", ")}`) : null,
    );
  }
  return result;
}

// School portal sessions are keyed by school username, not Facebook ID.
// Serialize all Facebook accounts sharing the same school credentials across
// scraper processes, otherwise one login can invalidate the other session.
async function scrapeAccount(account, torIdx, useTor, silent = false, notifyLoginFailure = false) {
  return withSchoolScrapeLock(account.username, () =>
    scrapeAccountUnlocked(account, torIdx, useTor, silent, notifyLoginFailure)
  );
}

async function main() {
  const scraperStatus = await db.getSystemSetting("scraper_status", "running");
  if (scraperStatus === "stopped") {
    console.log("Scraper disabled (scraper_status=stopped); exiting.");
    return;
  }
  const args = process.argv.slice(2);
  const useTor = !args.includes("--no-tor") && !args.includes("--direct");
  const parallel = args.includes("--parallel");
  const silent = args.includes("--silent");
  const notifyLoginFailure = args.includes("--notify-login-failure");
  const resumeIncomplete = args.includes("--resume");
  const accountFilter = args.find((a) => a.startsWith("--account="));
  const filterUser = accountFilter ? accountFilter.split("=")[1] : null;
  const fbIdFilter = args.find((a) => a.startsWith("--fb-id="));
  const filterFbId = fbIdFilter ? fbIdFilter.split("=")[1] : null;

  const isFullScrape = !filterFbId && !filterUser;
  const forceFull = args.includes("--full");
  releaseFullScrapeLock = isFullScrape ? acquireFullScrapeLock() : null;
  if (isFullScrape && !releaseFullScrapeLock) {
    console.log("Full scraper already running; exiting without duplicate run.");
    return;
  }

  let rawAccounts = await db.getAllUsers();
  if (isFullScrape && resumeIncomplete && !forceFull) {
    syncProgress.recoverStaleRuns();
    const resumableFbIds = syncProgress.getResumableAccountIds();
    if (resumableFbIds.length) {
      const resumableSet = new Set(resumableFbIds);
      rawAccounts = rawAccounts.filter(account => resumableSet.has(account.fb_id));
      console.log(`Resuming ${rawAccounts.length}/${resumableFbIds.length} accounts from incomplete scraper run.`);
    }
  }
  if (filterFbId) {
    rawAccounts = rawAccounts.filter((a) => a.fb_id === filterFbId);
  } else if (filterUser) {
    rawAccounts = rawAccounts.filter((a) => a.username === filterUser);
  }

  const accounts = rawAccounts.map((a) => ({
    fb_id: a.fb_id,
    username: a.username,
    password: crypto.decrypt(a.password_enc),
    role: a.role,
    label: a.username,
  }));

  if (!accounts.length) {
    console.log("No accounts found in database.");
    return;
  }

  const mode = parallel ? "PARALLEL" : "SEQUENTIAL";
  let privateTor = null;
  let privateTorIdx = 0;
  if (useTor && !parallel) {
    // Reserve indices above full-scrape pool (0-4) so new-user syncs do not share one SOCKS port.
    privateTorIdx = 10 + (process.pid % 1000);
    privateTor = await startTorInstance(privateTorIdx);
    if (!privateTor) {
      console.log("Failed to start private Tor instance for account scrape.");
      return;
    }
  }
  progressRunId = syncProgress.startRun(accounts, { mode, useTor });
  console.log(`Scraping ${accounts.length} account(s), Tor: ${useTor ? "ON" : "OFF"}, Mode: ${mode}, Silent: ${silent}\n`);

  if (parallel && useTor) {
    const maxParallel = computeMaxParallel(accounts.length);
    const needed = Math.min(accounts.length, maxParallel);
    console.log(`Starting ${needed} Tor instances (scale: 1 per 10 users, max: ${maxParallel})...\n`);
    const instances = await startMultipleTor(needed);
    if (!instances.length) {
      syncProgress.finishRun(progressRunId, "failed", "Failed to start Tor instances");
      console.log("Failed to start Tor instances. Run: sudo pacman -S tor");
      return;
    }

    const chunks = [];
    for (let i = 0; i < accounts.length; i += instances.length) {
      chunks.push(accounts.slice(i, i + instances.length));
    }

    for (const chunk of chunks) {
      if (progressRunId) syncProgress.touchRun(progressRunId);
      const promises = chunk.map((account, i) => {
        const torIdx = instances[i % instances.length].idx;
        return scrapeAccount(account, torIdx, true, silent, notifyLoginFailure);
      });
      await Promise.all(promises);

      for (const inst of instances) {
        await rotateIP(inst.idx);
      }
      if (progressRunId) syncProgress.touchRun(progressRunId);
    }

    stopAllTor();
  } else if (parallel && !useTor) {
    console.log("Parallel without Tor: running sequentially (same IP = instant block)\n");
    for (const account of accounts) {
      await scrapeAccount(account, 0, false, silent, notifyLoginFailure);
    }
  } else {
    const timeoutMs = Number.parseInt(process.env.SCRAPER_ACCOUNT_TIMEOUT_MS || "0", 10) || 0;
    const queue = accounts.slice();
    let index = 0;
    let processed = 0;
    const pushed = new Set();
    // Round-robin: nick nào fail quá lâu sẽ bị đẩy về cuối hàng đợi,
    // xử các nick khác trước, rồi quay lại sau.
    while (queue.length > 0 && processed < accounts.length * 2) {
      const account = queue[index % queue.length];
      console.log(`\n=== ${account.label || account.username} ===`);
      await scrapeAccount(account, privateTor ? privateTorIdx : 0, useTor, silent, notifyLoginFailure);
      processed++;
      const result = await loadResult(account);
      const done = Object.keys(result).length;
      const complete = done === PAGES.length;
      if (complete) {
        // Remove completed accounts from the queue so they aren't retried again.
        queue.splice(index % queue.length, 1);
      } else if (timeoutMs > 0 && !pushed.has(account.fb_id)) {
        // Nick fail quá lâu: đẩy về cuối hàng đợi, xử nick khác trước.
        console.log(`  [${account.username}] Incomplete after timeout — deferring to end of queue.`);
        queue.splice(index % queue.length, 1);
        queue.push(account);
        pushed.add(account.fb_id);
        // Không tăng index: nick vừa đẩy về cuối sẽ được xử lại sau vòng này.
      } else {
        index++;
      }
      if (useTor && queue.length > 0) {
        await rotateIP(privateTor ? privateTorIdx : 0);
      }
    }
    if (privateTor) stopAllTor();
  }

  console.log("\n=== Summary ===");
  let allComplete = true;
  for (const account of accounts) {
    const result = await loadResult(account);
    const done = Object.keys(result).length;
    const status = done === PAGES.length ? "COMPLETE" : "INCOMPLETE";
    if (done < PAGES.length) allComplete = false;
    console.log(`${account.username}: ${done}/${PAGES.length} ${status}`);
  }

  syncProgress.finishRun(progressRunId, allComplete ? "complete" : "incomplete");
  if (!allComplete) {
    console.log("\nRe-run to continue incomplete accounts. Progress is saved.");
    process.exitCode = 2;
  }
}

module.exports = { computeMaxParallel, main };

if (require.main === module) {
  main()
    .catch((err) => {
      if (progressRunId) syncProgress.finishRun(progressRunId, "failed", err.message);
      console.error(err);
      process.exit(1);
    })
    .finally(async () => {
      if (typeof releaseFullScrapeLock === "function") releaseFullScrapeLock();
      // Disconnect MongoDB to prevent connection pool leak in child processes
      try {
        const mongoose = require("mongoose");
        await mongoose.disconnect();
        console.log("[scrape] MongoDB disconnected.");
      } catch {}
    });
}

