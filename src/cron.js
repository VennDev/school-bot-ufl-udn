const { spawn } = require("child_process");
const path = require("path");
const db = require("./db");
const messenger = require("./messenger");
const mailer = require("./mailer");
const { parseTuitionData } = require("./changeDetector");
const syncProgress = require("./syncProgress");

const scraperPath = path.resolve(__dirname, "./scrape.js");
let schedulerInterval = null;
let reminderInterval = null;
let scraperRunning = false; // prevent overlapping scheduled runs

// Dedup: track sent reminders so hourly checkExamReminders doesn't spam.
// Keys: "exam:${fbId}:${subject}:${dateStr}:${daysUntil}" and "tuition:${fbId}:${termKeys}"
const sentReminders = new Set();
const TUITION_WARN_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
// Purge stale exam keys every 24h to prevent unbounded growth
setInterval(() => {
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  for (const key of sentReminders) {
    if (key.startsWith("exam:") && !key.includes(todayStr)) sentReminders.delete(key);
  }
}, 24 * 60 * 60 * 1000).unref();

function parseDate(str) {
  if (!str) return null;
  const parts = String(str).trim().split(/[\/\-]/);
  if (parts.length !== 3) return null;
  const [d, m, rawY] = parts.map(Number);
  if (!d || !m || !rawY) return null;
  const y = rawY < 100 ? rawY + 2000 : rawY;
  return new Date(y, m - 1, d);
}

function normHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function examCols(lichThi) {
  const headers = Array.isArray(lichThi?.[0]) ? lichThi[0].map(normHeader) : [];
  const find = re => headers.findIndex(h => re.test(h));
  const at = (re, fallback) => { const idx = find(re); return idx >= 0 ? idx : fallback; };
  return {
    subject: at(/ten hoc phan|ten mon/, 2),
    date: at(/^ngay thi$|^ngay$/, 3),
    time: at(/gio thi|thoi gian thi|^gio$/, 5),
    room: at(/phong thi|^phong$/, 9),
    format: at(/hinh thuc/, 10),
    year: find(/nam hoc/),
    semester: find(/hoc ky/),
  };
}

function normalizeTermText(value) {
  const str = String(value || "").trim();
  const num = str.match(/(\d+)/);
  if (num) return `Kỳ ${num[1]}`;
  const roman = { i: "1", ii: "2", iii: "3", iv: "4" };
  const lower = str.toLowerCase().replace(/\s+/g, "");
  return roman[lower] ? `Kỳ ${roman[lower]}` : "";
}

function resolveExamTerm(exam, cols, examDate, terms) {
  const rawYear = cols.year >= 0 ? String(exam[cols.year] || "") : "";
  const yearMatch = rawYear.match(/\b(\d{4})\s*[-–—]\s*(\d{4})\b/);
  let year = yearMatch ? `${yearMatch[1]}-${yearMatch[2]}` : "";
  if (!year) {
    const start = examDate.getMonth() + 1 >= 8 ? examDate.getFullYear() : examDate.getFullYear() - 1;
    year = `${start}-${start + 1}`;
  }

  const rawSem = cols.semester >= 0 ? exam[cols.semester] : "";
  let term = normalizeTermText(rawSem);
  if (!term) {
    const m = examDate.getMonth() + 1;
    term = (m >= 9 || m <= 2) ? "Kỳ 1" : (m <= 6 ? "Kỳ 2" : "Kỳ 3");
  }

  const exactLabel = `${year} - ${term}`;
  if (terms.has(exactLabel)) return exactLabel;
  if (cols.semester < 0) {
    for (const label of terms.keys()) {
      if (label.startsWith(`${year} - Đợt`)) return label;
    }
  }
  return null;
}

function isSameDay(a, b) {
  const da = new Date(a);
  return da.getFullYear() === b.getFullYear() && da.getMonth() === b.getMonth() && da.getDate() === b.getDate();
}

async function checkExamReminders(nowOverride = null) {
  const botStatus = await db.getSystemSetting("bot_status", "running");
  if (botStatus === "stopped") return;

  const users = await db.getAllUsers();
  const now = nowOverride ? new Date(nowOverride) : new Date();
  now.setHours(0, 0, 0, 0);

  for (const u of users) {
    try {
      const data = await db.getScrapedData(u.fb_id);
      if (!data) continue;

      const settings = await db.getSettings(u.fb_id);

      // Check exam reminders if enabled
      if (settings.notify_exam && data.lich_thi) {
        const lichThi = JSON.parse(data.lich_thi);
        if (lichThi && lichThi.length >= 2) {
          const cols = examCols(lichThi);
          let recentExamLogs = null;

          for (const exam of lichThi.slice(1)) {
            const dateStr = exam[cols.date];
            const examDate = parseDate(dateStr);
            if (!examDate) continue;

            const daysUntil = Math.ceil((examDate - now) / (1000 * 60 * 60 * 24));

            if (daysUntil === 0 || daysUntil === 1) {
              const subject = exam[cols.subject] || "?";
              const reminderKey = `exam:${u.fb_id}:${subject}:${dateStr}:${daysUntil}`;
              if (sentReminders.has(reminderKey)) continue;

              const label = daysUntil === 0 ? "HÔM NAY THI" : "NGÀY MAI THI";
              if (recentExamLogs === null) {
                recentExamLogs = await db.getChangeLogs(u.fb_id, 20, "exam_reminder");
              }
              const alreadyLoggedToday = recentExamLogs.some(log =>
                log.createdAt && isSameDay(log.createdAt, now) &&
                String(log.content || "").includes(label) &&
                String(log.content || "").includes(subject)
              );
              if (alreadyLoggedToday) {
                sentReminders.add(reminderKey);
                continue;
              }
              sentReminders.add(reminderKey);

              // Utility Template: ufl_exam_reminder (5 params: subject, date, time, room, format)
              messenger.sendUtilityMessage(u.fb_id, "EVENT_REMINDER", [
                subject,
                dateStr || "?",
                exam[cols.time] || "?",
                exam[cols.room] || "?",
                exam[cols.format] || "?"
              ]).catch(err => console.error(`[cron] Exam reminder send failed for ${u.fb_id}:`, err.message));
              const msg = `(!) ${label} môn: ${subject}\n[@] Giờ: ${exam[cols.time]} | [#] Phòng: ${exam[cols.room]}\n[?] Hình thức: ${exam[cols.format] || "?"}`;
              await db.logChange(u.fb_id, "exam_reminder", msg);
              const emailSubject = daysUntil === 0 ? "[UFL Bot] Nhắc nhở thi hôm nay" : "[UFL Bot] Nhắc nhở thi ngày mai";
              if (settings.email) mailer.sendEmail(settings.email, emailSubject, msg);
            }
          }
        }
      }

      // Tuition alert: check if an exam in the next 7 days belongs to a term with unpaid tuition
      if (settings.notify_tuition && data.lich_thi && data.hoc_phi) {
        const lichThi = JSON.parse(data.lich_thi);
        const hocPhi = JSON.parse(data.hoc_phi);

        if (lichThi && lichThi.length >= 2 && hocPhi && hocPhi.length > 0) {
          const cols = examCols(lichThi);
          const terms = parseTuitionData(hocPhi);
          const debtMap = new Map();
          const upcomingExams = [];

          for (const exam of lichThi.slice(1)) {
            const dateStr = exam[cols.date];
            const examDate = parseDate(dateStr);
            if (!examDate) continue;

            const daysUntil = (examDate - now) / (1000 * 60 * 60 * 24);
            if (daysUntil < 0 || daysUntil > 7) continue;

            const termLabel = resolveExamTerm(exam, cols, examDate, terms);
            const info = termLabel ? terms.get(termLabel) : null;
            if (!info?.debt) continue;

            debtMap.set(termLabel, info);
            upcomingExams.push(`${exam[cols.subject]} (Thi ngày ${dateStr})`);
          }

          if (debtMap.size > 0 && upcomingExams.length > 0) {
            const termKeys = [...debtMap.keys()].sort();
            const tuitionKey = `tuition:${u.fb_id}:${termKeys.join("|")}`;
            if (sentReminders.has(tuitionKey)) continue;

            const recentTuitionLogs = await db.getChangeLogs(u.fb_id, 20, "tuition_exam_warning");
            const checkKeys = termKeys.slice(0, 3);
            const alreadyWarned = recentTuitionLogs.some(log => {
              const age = log.createdAt ? (now.getTime() - new Date(log.createdAt).getTime()) : 0;
              return age < TUITION_WARN_COOLDOWN_MS &&
                checkKeys.every(k => String(log.content || "").includes(k));
            });
            if (alreadyWarned) {
              sentReminders.add(tuitionKey);
              continue;
            }
            sentReminders.add(tuitionKey);

            const debtDetails = termKeys.map(label => {
              const info = debtMap.get(label);
              const amt = info.amount ? ` (${info.amount.toLocaleString("vi-VN")}đ)` : "";
              return `${label}: Còn nợ${amt}`;
            });
            const alertMsg = `⚠️ CẢNH BÁO HỌC PHÍ TRƯỚC KÌ THI!\n\nBạn có lịch thi sắp tới trong vòng 7 ngày:\n- ${upcomingExams.join("\n- ")}\n\nTuy nhiên, hệ thống ghi nhận bạn vẫn chưa hoàn thành học phí:\n- ${debtDetails.slice(0, 3).join("\n- ")}\n\nVui lòng hoàn thành học phí sớm để tránh bị cấm thi hoặc ảnh hưởng kết quả thi.`;
            // Utility Template: ufl_tuition_alert (1 param: full alert text)
            messenger.sendUtilityMessage(u.fb_id, "TUITION_ALERT", [alertMsg])
              .catch(err => console.error(`[cron] Tuition alert send failed for ${u.fb_id}:`, err.message));
            await db.logChange(u.fb_id, "tuition_exam_warning", alertMsg);
            if (settings.email) mailer.sendEmail(settings.email, "[UFL Bot] Cảnh báo học phí trước kì thi", alertMsg);
          }
        }
      }
    } catch (e) {
      console.error(`[cron] Error processing user ${u.fb_id} in checkExamReminders:`, e.message);
    }
  }
}

async function runScraper({ resume = false, source = "scheduled" } = {}) {
  if (scraperRunning) {
    console.log(`[cron] Scraper skipped (${source}): previous run still in progress.`);
    return false;
  }
  const botStatus = await db.getSystemSetting("bot_status", "running");
  if (botStatus === "stopped") {
    console.log(`[cron] Scraper skipped (${source}): Bot is stopped.`);
    return false;
  }
  const scraperStatus = await db.getSystemSetting("scraper_status", "running");
  if (scraperStatus === "stopped") {
    console.log(`[cron] Scraper skipped (${source}): Scraper is stopped.`);
    return false;
  }
  scraperRunning = true;
  console.log(`[cron] Starting ${source} scrape: ${new Date().toISOString()}`);

  const mode = await db.getSystemSetting("scraper_mode", "parallel");
  const scope = resume ? "--resume" : "--full";
  const cmd = `node ${scraperPath} --silent ${scope} ${mode === "parallel" ? "--parallel" : ""}`;

  const child = spawn(process.execPath, [scraperPath, "--silent", ...(resume ? ["--resume"] : ["--full"]), ...(mode === "parallel" ? ["--parallel"] : [])], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.on("data", chunk => console.log(`[cron] ${source}: ${String(chunk).trimEnd()}`));
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.on("error", err => {
    scraperRunning = false;
    console.error(`[cron] ${source} scraper failed to start:`, err.message);
  });
  child.on("close", (code, signal) => {
    scraperRunning = false;
    if (code !== 0) {
      console.error(`[cron] ${source} scraper failed: code=${code} signal=${signal || "none"}`);
      if (stderr) console.error(`[cron] ${source} scraper stderr:`, stderr);
      return;
    }
    console.log(`[cron] ${source} scraper completed successfully.`);
  });
  return true;
}

let schedulerTimeout = null;

async function getIntervalHours() {
  const intervalHours = parseInt(await db.getSystemSetting("scraper_interval", "4"), 10);
  return Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 4;
}

async function scheduleNextRun() {
  // With full-page refresh, 1-5min is too aggressive — school server will rate-limit.
  const intervalHours = await getIntervalHours();
  const minMs = Math.max(intervalHours * 60 * 60 * 1000, 30 * 60 * 1000); // min 30min
  // Add 0-15min random jitter to avoid all users hitting at same second
  const jitterMs = Math.floor(Math.random() * 15 * 60 * 1000);
  const delayMs = minMs + jitterMs;

  const delayMins = Math.round(delayMs / 60000);
  console.log(`[cron] Next full refresh in ~${delayMins} minutes.`);

  if (schedulerTimeout) clearTimeout(schedulerTimeout);
  schedulerTimeout = setTimeout(async () => {
    await runScraper({ source: "scheduled" });
    await scheduleNextRun();
  }, delayMs);
}

async function startScheduler() {
  const intervalHours = await getIntervalHours();
  const syncOnStart = /^(1|true|yes)$/i.test(process.env.SCRAPER_SYNC_ON_START || "false");
  const resumeOnStart = !/^(0|false|no)$/i.test(process.env.SCRAPER_RESUME_ON_START || "true");
  console.log(`[cron] Scheduler started (full-page refresh every ~${intervalHours}h + 0-15min jitter).`);

  if (syncOnStart || (resumeOnStart && syncProgress.getResumableAccountIds().length > 0)) {
    console.log(syncOnStart ? "[cron] Starting scraper on startup." : "[cron] Resuming incomplete scraper run on startup.");
    await runScraper({ resume: !syncOnStart, source: syncOnStart ? "startup" : "resume" });
  } else {
    console.log("[cron] Startup scrape disabled. Set SCRAPER_SYNC_ON_START=true to enable it.");
  }
  await checkExamReminders();

  await scheduleNextRun();

  if (reminderInterval) clearInterval(reminderInterval);
  reminderInterval = setInterval(checkExamReminders, 60 * 60 * 1000);
}

module.exports = { startScheduler, checkExamReminders, runScraper, _sentReminders: sentReminders };
