const assert = require("assert");
const db = require("../src/db");
const messenger = require("../src/messenger");
const mailer = require("../src/mailer");

const sent = [];
const logs = [];

db.getSystemSetting = async (_k, def) => def;
db.getAllUsers = async () => [{ fb_id: "u1" }];
db.getSettings = async () => ({ notify_exam: 1, notify_tuition: 1, email: null });
db.getChangeLogs = async (fbId, _limit, type) =>
  logs.filter(l => l.fb_id === fbId && (!type || l.type === type)).slice().reverse();
db.logChange = async (fb_id, type, content) => {
  logs.push({ fb_id, type, content, createdAt: currentMockNow });
};
messenger.sendUtilityMessage = async (fb_id, templateKey, params) => {
  sent.push({ fb_id, templateKey, params });
};
mailer.sendEmail = async () => {};

let currentMockNow = new Date(2026, 4, 10, 8, 0, 0); // 10/05/2026
let mockData = null;
db.getScrapedData = async () => mockData;

const { checkExamReminders, _sentReminders } = require("../src/cron");

const examHeaders = ["STT", "Mã học phần", "Tên học phần", "Ngày thi", "Ca thi", "Giờ thi", "Lần thi", "Đợt thi", "Số báo danh", "Phòng thi", "Hình thức", "Năm học", "Học kỳ"];
const tuitionHeaders = ["Học kỳ", "Năm học", "Mức học phí", "Miễn giảm", "Số tiền phải nộp", "Số tiền đã nộp", "Thừa thiếu"];

(async () => {
  // 1. Old term has debt, current exam term (2025-2026 - Kỳ 2) is paid -> 0 alerts
  mockData = {
    lich_thi: JSON.stringify([
      examHeaders,
      ["1", "4111", "Ngữ âm", "14/05/2026", "1", "7h30", "1", "1", "10", "A101", "Tự luận", "2025-2026", "Kỳ 2"],
    ]),
    hoc_phi: JSON.stringify([{
      headers: tuitionHeaders,
      rows: [
        ["1", "2024-2025", "5.000.000,00 ₫", "0,00 ₫", "5.000.000,00 ₫", "4.000.000,00 ₫", "1.000.000,00 ₫"],
        ["2", "2025-2026", "6.000.000,00 ₫", "0,00 ₫", "6.000.000,00 ₫", "6.000.000,00 ₫", "0,00 ₫"],
      ],
    }]),
  };
  await checkExamReminders(currentMockNow);
  assert.strictEqual(sent.length, 0, "Paid current term must not trigger warning for old debt");

  // 2. Current term has debt + old term has debt -> warn ONLY current term, once
  mockData.hoc_phi = JSON.stringify([{
    headers: tuitionHeaders,
    rows: [
      ["1", "2024-2025", "5.000.000,00 ₫", "0,00 ₫", "5.000.000,00 ₫", "4.000.000,00 ₫", "1.000.000,00 ₫"],
      ["2", "2025-2026", "6.000.000,00 ₫", "0,00 ₫", "6.000.000,00 ₫", "0,00 ₫", "6.000.000,00 ₫"],
    ],
  }]);
  await checkExamReminders(currentMockNow);
  assert.strictEqual(sent.length, 1, "Unpaid current term must send 1 warning");
  assert.match(sent[0].params[0], /2025-2026 - Kỳ 2: Còn nợ/);
  assert.doesNotMatch(sent[0].params[0], /2024-2025 - Kỳ 1/);

  // 3. Same day rerun + next day + simulated restart (_sentReminders.clear()) -> NO spam
  await checkExamReminders(currentMockNow);
  currentMockNow = new Date(2026, 4, 11, 9, 0, 0);
  await checkExamReminders(currentMockNow);
  _sentReminders.clear();
  await checkExamReminders(currentMockNow);
  assert.strictEqual(sent.length, 1, "Must not re-send on next day or after server restart");

  // 4. Exam reminder (NGÀY MAI THI) must also not resend after restart on same day
  currentMockNow = new Date(2026, 4, 13, 8, 0, 0);
  await checkExamReminders(currentMockNow);
  assert.strictEqual(sent.filter(s => s.templateKey === "EVENT_REMINDER").length, 1);
  _sentReminders.clear();
  await checkExamReminders(currentMockNow);
  assert.strictEqual(sent.filter(s => s.templateKey === "EVENT_REMINDER").length, 1, "Exam reminder must not spam after restart");

  // 5. Next term (2026-2027 - Kỳ 1) unpaid -> warns once for new term
  currentMockNow = new Date(2026, 11, 10, 8, 0, 0); // 10/12/2026
  mockData = {
    lich_thi: JSON.stringify([
      examHeaders,
      ["1", "4112", "Dịch 1", "15/12/2026", "1", "7h30", "1", "1", "10", "B202", "Tự luận", "2026-2027", "Kỳ 1"],
    ]),
    hoc_phi: JSON.stringify([{
      headers: tuitionHeaders,
      rows: [
        ["2", "2025-2026", "6.000.000,00 ₫", "0,00 ₫", "6.000.000,00 ₫", "0,00 ₫", "6.000.000,00 ₫"],
        ["1", "2026-2027", "7.000.000,00 ₫", "0,00 ₫", "7.000.000,00 ₫", "0,00 ₫", "7.000.000,00 ₫"],
      ],
    }]),
  };
  await checkExamReminders(currentMockNow);
  const tuitionMsgs = sent.filter(s => s.templateKey === "TUITION_ALERT");
  assert.strictEqual(tuitionMsgs.length, 2, "New semester must trigger its own warning");
  assert.match(tuitionMsgs[1].params[0], /2026-2027 - Kỳ 1: Còn nợ/);

  console.log("All exam tuition reminder tests passed OK!");
})().catch(err => {
  console.error(err);
  process.exit(1);
});
