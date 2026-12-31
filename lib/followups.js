// lib/followups.js
import {
  FOLLOWUP_DELAY_MS,
  FOLLOWUP_30D_MS,
  TIMEOUT,
  enforcePronouns,
  fetchBangGiaRows,
  fetchWithTimeout,
  getSupabaseConfig,
  logAndNotify,
  saveMessageLog,
  sendZaloMessage,
} from "./core.js";

const ADMIN_PHONE = (process.env.ADMIN_PHONE || "0888996866").trim();
const WINDOW_DAYS = 60;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const MAX_SENDS_PER_RUN = 40;
const AUTO_PREFIX = "[AUTO_";

// Khách đã kết thúc giao dịch thì không nhắc lại.
const CLOSED_INTENTS = new Set(["VPOINT_CLOSE", "VPOINT_BANK_INFO"]);

const ASK_AMOUNT_FOLLOWUP =
  `Dạ anh/chị có bao nhiêu VPoint ạ? Anh/chị cho em biết để em báo giá nhé ạ. ` +
  `Hoặc anh/chị liên hệ trực tiếp anh Hải số ${ADMIN_PHONE} ạ.`;

const REMINDER_30D_TEXT =
  "Dạ em nhắn lại anh/chị ạ. Em vẫn thu VPoint nhé. " +
  `Nếu anh/chị có VPoint cần bán hoặc muốn mua thì nhắn em, hoặc liên hệ trực tiếp anh Hải số ${ADMIN_PHONE} để chốt nhanh ạ.`;

const CONTACT_LINE = `Anh/chị liên hệ trực tiếp anh Hải số ${ADMIN_PHONE} để chốt nhanh ạ.`;

function isAuto(row) {
  return String(row?.user_text || "").startsWith(AUTO_PREFIX);
}

function formatBangGiaRows(rows) {
  return rows
    .map(
      (r) =>
        `- ${r.hang_muc || r.ten || r.loai || "VPoint"}: ${
          r.chi_tiet ?? r.gia ?? r.don_gia ?? ""
        }`
    )
    .join("\n");
}

function buildFullPriceTableMessage(bangGiaRows) {
  const table =
    bangGiaRows.length > 0
      ? formatBangGiaRows(bangGiaRows)
      : [
          "- VPoint >= 10k: 92%",
          "- VPoint < 10k: 90%",
          "- Voucher VinFast: Hỗ trợ theo từng đợt phát hành.",
          "- Voucher Vinmec: Hỗ trợ theo điều kiện thực tế.",
          "- Đóng học Vinschool: Hỗ trợ toàn quốc (cần mã học sinh và kỳ đóng).",
        ].join("\n");
  return `Bảng giá hiện tại như sau:\n${table}\n${CONTACT_LINE}`;
}

// Lấy toàn bộ tin trong khoảng thời gian, theo từng trang, mới nhất trước.
async function fetchRecentRows(sinceIso) {
  const { url, key } = getSupabaseConfig();
  const rows = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?created_at=gte.${encodeURIComponent(sinceIso)}` +
        `&select=chat_id,intent,user_text,reply_text,created_at` +
        `&order=created_at.desc&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.followupQuery
    );
    if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);

    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error("Supabase trả về dữ liệu không hợp lệ");

    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return rows;
}

// Các khách đang được admin tiếp quản (handoff_human = true): bot không nhắc.
async function fetchHandoffChats() {
  const { url, key } = getSupabaseConfig();
  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_conversations?handoff_human=eq.true&select=chat_id&limit=5000`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.followupQuery
    );
    if (!res.ok) return new Set();
    const rows = await res.json();
    return new Set((Array.isArray(rows) ? rows : []).map((r) => String(r.chat_id)));
  } catch {
    return new Set();
  }
}

function groupByChat(rows) {
  const byChat = new Map();
  for (const row of rows) {
    if (!row?.chat_id) continue;
    const key = String(row.chat_id);
    if (!byChat.has(key)) byChat.set(key, []);
    byChat.get(key).push(row); // giữ thứ tự mới -> cũ
  }
  return byChat;
}

// Trong chu kỳ im lặng hiện tại đã nhắc 30 ngày chưa (chu kỳ kết thúc khi khách nhắn lại).
function hasReminded30dThisSilence(chatRows) {
  for (const row of chatRows) {
    if (row.intent === "FOLLOWUP_30D") return true;
    if (!isAuto(row)) return false;
  }
  return false;
}

// Gửi tin cho khách và ghi log. notifyAdmin = true thì báo admin.
async function sendAndLog({ chatId, text, intent, keyPart, notifyAdmin }) {
  const reply = enforcePronouns(text);
  const sent = await sendZaloMessage(chatId, reply);

  const record = {
    message_id: `${keyPart}_${chatId}`,
    chat_id: chatId,
    intent,
    msg_type: "system_followup",
    user_text: `[AUTO_${intent}]`,
    reply_text: reply,
    sent,
  };

  if (notifyAdmin) {
    await logAndNotify(record);
  } else {
    await saveMessageLog(record);
  }
  return sent;
}

export async function processFollowups() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) {
    return { ok: false, error: "Missing Supabase config" };
  }

  const sinceIso = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString();

  let rows;
  try {
    rows = await fetchRecentRows(sinceIso);
  } catch (e) {
    return { ok: false, error: e?.message || "Fetch failed" };
  }

  const handoff = await fetchHandoffChats();
  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  const byChat = groupByChat(rows);
  const now = Date.now();

  let sent30m = 0;
  let sent30d = 0;
  let skipped = 0;
  let sends = 0;
  let bangGiaRows = null; // chỉ tải một lần cho cả đợt

  for (const [chatId, chatRows] of byChat.entries()) {
    if (sends >= MAX_SENDS_PER_RUN) break;
    if (chatId === adminId) continue;
    if (handoff.has(chatId)) {
      skipped++;
      continue;
    }

    try {
      const last = chatRows[0];
      const lastTime = new Date(last?.created_at).getTime();
      if (Number.isNaN(lastTime)) continue;
      const elapsed = now - lastTime;

      // Quá 30 ngày im lặng: nhắc một lần trong chu kỳ, trừ khách đã kết thúc giao dịch.
      if (elapsed >= FOLLOWUP_30D_MS) {
        const lastCustomer = chatRows.find((r) => !isAuto(r));
        if (lastCustomer && CLOSED_INTENTS.has(lastCustomer.intent)) continue;
        if (hasReminded30dThisSilence(chatRows)) continue;

        const sent = await sendAndLog({
          chatId,
          text: REMINDER_30D_TEXT,
          intent: "FOLLOWUP_30D",
          keyPart: `followup30d_${Math.floor(now / 86400000)}`,
          notifyAdmin: false,
        });
        if (sent) sent30d++;
        sends++;
        continue;
      }

      // Theo dõi ngắn hạn (sau 30 phút): chỉ áp dụng khi chưa quá 30 ngày.
      if (elapsed < FOLLOWUP_DELAY_MS) continue;
      if (last.intent === "FOLLOWUP_2" || last.intent === "FOLLOWUP_30D") continue;

      // Bước 1: khách đang bán, đã hỏi số lượng nhưng chưa trả lời.
      if (last.intent === "VPOINT_SELL_ASK_AMOUNT" && /bao nhiêu vpoint/i.test(last.reply_text || "")) {
        const sent = await sendAndLog({
          chatId,
          text: ASK_AMOUNT_FOLLOWUP,
          intent: "FOLLOWUP_1",
          keyPart: `followup1_${Math.floor(now / 60000)}`,
          notifyAdmin: true,
        });
        if (sent) sent30m++;
        sends++;
        continue;
      }

      // Bước 2: vẫn chưa trả lời, gửi bảng giá kèm hướng liên hệ.
      if (last.intent === "FOLLOWUP_1") {
        if (bangGiaRows === null) bangGiaRows = await fetchBangGiaRows();
        const sent = await sendAndLog({
          chatId,
          text: buildFullPriceTableMessage(bangGiaRows),
          intent: "FOLLOWUP_2",
          keyPart: `followup2_${Math.floor(now / 60000)}`,
          notifyAdmin: true,
        });
        if (sent) sent30m++;
        sends++;
      }
    } catch (e) {
      // Một khách lỗi không làm hỏng cả đợt.
      console.error("[Followup] chat failed:", chatId, e?.message || e);
    }
  }

  return {
    ok: true,
    checked: byChat.size,
    skipped,
    sent: sent30m + sent30d,
    sent30m,
    sent30d,
    capped: sends >= MAX_SENDS_PER_RUN,
  };
}
