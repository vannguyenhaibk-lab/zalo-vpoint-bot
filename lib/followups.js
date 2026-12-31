// lib/followups.js
import {
  FOLLOWUP_DELAY_MS,
  FOLLOWUP_30D_MS,
  MONTHLY_REMINDER_TEXT,
  TIMEOUT,
  enforcePronouns,
  fetchBangGiaRows,
  fetchWithTimeout,
  getSupabaseConfig,
  logAndNotify,
  sendZaloMessage,
} from "./core.js";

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
  if (bangGiaRows.length > 0) {
    return "Bảng giá hiện tại như sau:\n" + formatBangGiaRows(bangGiaRows);
  }
  // Dự phòng khi bảng bang_gia trống hoặc lỗi.
  return [
    "Bảng giá hiện tại như sau:",
    "- VPoint >= 10k: 92%",
    "- VPoint < 10k: 90%",
    "- Voucher VinFast: Hỗ trợ theo từng đợt phát hành.",
    "- Voucher Vinmec: Hỗ trợ theo điều kiện thực tế.",
    "- Đóng học Vinschool: Hỗ trợ toàn quốc (cần mã học sinh và kỳ đóng).",
  ].join("\n");
}

// ordered: cũ -> mới. Trả true nếu trong chu kỳ hiện tại đã gửi nhắc 30 ngày.
// Chu kỳ kết thúc khi khách nhắn lại.
function hasSent30dInCurrentCycle(ordered) {
  for (let i = ordered.length - 1; i >= 0; i--) {
    const r = ordered[i];
    if (r.intent === "FOLLOWUP_30D") return true;
    if (r.user_text && !String(r.user_text).startsWith("[AUTO_FOLLOWUP_")) {
      return false;
    }
  }
  return false;
}

function isAskingForVPoint(replyText) {
  const reply = String(replyText || "");
  return (
    /bao nhiêu vpoint|bao nhiêu điểm|vinclub/i.test(reply) &&
    !/(90%|92%|trên 100k)/i.test(reply)
  );
}

export async function processFollowups() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) {
    return { ok: false, error: "Missing Supabase config" };
  }

  const sinceIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
  const res = await fetchWithTimeout(
    `${url}/rest/v1/zalo_messages?created_at=gte.${encodeURIComponent(
      sinceIso
    )}&select=chat_id,intent,user_text,reply_text,created_at&order=created_at.desc&limit=1000`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    TIMEOUT.followupQuery
  );

  if (!res.ok) {
    return { ok: false, error: `Supabase HTTP ${res.status}` };
  }

  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: true, checked: 0, sent: 0, sent30m: 0, sent30d: 0 };
  }

  const byChat = new Map();
  for (const row of rows) {
    if (!row?.chat_id) continue;
    if (!byChat.has(row.chat_id)) byChat.set(row.chat_id, []);
    byChat.get(row.chat_id).push(row);
  }

  const now = Date.now();
  let sent30m = 0;
  let sent30d = 0;
  let bangGiaRows = null; // chỉ tải một lần cho cả đợt

  for (const [chatId, chatRows] of byChat.entries()) {
    try {
      // chatRows đang mới -> cũ, nên ordered là cũ -> mới.
      const ordered = chatRows.slice().reverse();
      const last = ordered[ordered.length - 1];
      const lastTime = new Date(last?.created_at).getTime();
      if (!last?.created_at || Number.isNaN(lastTime)) continue;
      const elapsed = now - lastTime;

      // Nhắc sau 30 ngày, mỗi chu kỳ chỉ gửi một lần.
      if (elapsed >= FOLLOWUP_30D_MS && !hasSent30dInCurrentCycle(ordered)) {
        const text = enforcePronouns(MONTHLY_REMINDER_TEXT);
        const sent = await sendZaloMessage(chatId, text);
        await logAndNotify({
          message_id: `followup30d_${chatId}_${Math.floor(now / 86400000)}`,
          chat_id: chatId,
          intent: "FOLLOWUP_30D",
          msg_type: "system_followup",
          user_text: "[AUTO_FOLLOWUP_30D]",
          reply_text: text,
          sent,
        });
        if (sent) sent30d++;
        continue;
      }

      if (last.intent === "FOLLOWUP_2" || last.intent === "FOLLOWUP_30D") continue;
      if (elapsed < FOLLOWUP_DELAY_MS) continue;

      // Bước 1: khách chưa cho số VPoint, hỏi lại.
      if (last.intent === "VPOINT_PRICE" && isAskingForVPoint(last.reply_text)) {
        const text = enforcePronouns("Dạ anh/chị có bao nhiêu VPoint ạ?");
        const sent = await sendZaloMessage(chatId, text);
        await logAndNotify({
          message_id: `followup1_${chatId}_${Math.floor(now / 60000)}`,
          chat_id: chatId,
          intent: "FOLLOWUP_1",
          msg_type: "system_followup",
          user_text: "[AUTO_FOLLOWUP_1]",
          reply_text: text,
          sent,
        });
        if (sent) sent30m++;
        continue;
      }

      // Bước 2: vẫn chưa phản hồi, gửi bảng giá.
      if (last.intent === "FOLLOWUP_1") {
        if (bangGiaRows === null) bangGiaRows = await fetchBangGiaRows();
        const text = enforcePronouns(buildFullPriceTableMessage(bangGiaRows));
        const sent = await sendZaloMessage(chatId, text);
        await logAndNotify({
          message_id: `followup2_${chatId}_${Math.floor(now / 60000)}`,
          chat_id: chatId,
          intent: "FOLLOWUP_2",
          msg_type: "system_followup",
          user_text: "[AUTO_FOLLOWUP_2]",
          reply_text: text,
          sent,
        });
        if (sent) sent30m++;
      }
    } catch (e) {
      // Một khách lỗi không làm hỏng cả đợt.
      console.error("[Followup] chat failed:", chatId, e?.message || e);
    }
  }

  return {
    ok: true,
    checked: byChat.size,
    sent: sent30m + sent30d,
    sent30m,
    sent30d,
  };
}
