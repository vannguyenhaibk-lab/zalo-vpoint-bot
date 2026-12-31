// api/zalo-webhook.js
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const DEFAULT_ZALO_API_BASE = "https://bot-api.zaloplatforms.com";

function getHeader(req, name) {
  const target = name.toLowerCase();
  if (req.headers && typeof req.headers.get === "function") {
    return req.headers.get(target) || "";
  }
  const headers = req.headers || {};
  return headers[target] || headers[name] || "";
}

function parseJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

function extractZaloMessage(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const messageObj = data?.message || payload?.message || {};
  const senderObj = data?.sender || payload?.sender || messageObj?.from || {};

  const text =
    messageObj?.text ??
    messageObj?.msg ??
    messageObj?.caption ??
    data?.text ??
    payload?.text ??
    "";

  const chatId =
    messageObj?.chat?.id ??
    senderObj?.id ??
    data?.chat_id ??
    data?.user_id ??
    payload?.chat_id ??
    payload?.user_id ??
    "";

  const messageId =
    messageObj?.message_id ??
    messageObj?.id ??
    data?.message_id ??
    payload?.event_id ??
    "";

  const hasMedia = Boolean(
    messageObj?.photo ||
      messageObj?.photos ||
      messageObj?.image ||
      messageObj?.attachments ||
      data?.photo ||
      data?.attachments
  );

  return {
    text: String(text || "").trim(),
    chatId: String(chatId || "").trim(),
    messageId: String(messageId || "").trim(),
    hasMedia,
  };
}

function detectIntent(text, hasMedia) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";
  const t = text.toLowerCase();
  if (/vpoint|điểm vin|tỷ giá|giá|bảng giá|thu mua/.test(t)) return "VPOINT_PRICE";
  if (/vinschool|học phí|đóng học|biên lai/.test(t)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|vf\s*\d/.test(t)) return "VINFAST";
  if (/vinmec|gói khám|khám bệnh|thẻ sức khỏe/.test(t)) return "VINMEC";
  if (/uy tín|an toàn|cách giao dịch|quy trình|chuyển khoản/.test(t)) return "TRUST_PROCESS";
  if (/chốt|bán|mua|cần gấp|0\d{8,10}/.test(t)) return "LEAD";
  return "GENERAL";
}

function buildPromptByIntent(intent, text) {
  const baseRole =
    "Bạn là trợ lý Zalo của Hải (chuyên thu mua/bán VPoint, voucher VinFast, voucher Vinmec và hỗ trợ đóng học phí Vinschool toàn quốc). Trả lời ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt (tối đa 4-5 dòng). Không tự bịa giá nếu không có số liệu.";

  const guide = {
    VPOINT_PRICE:
      "Khách hỏi giá VPoint. Báo ngắn gọn quy trình và xin số lượng VPoint cần mua/bán để Hải báo giá tốt nhất.",
    VINSCHOOL:
      "Khách hỏi hỗ trợ đóng học phí Vinschool. Hướng dẫn gửi mã học sinh/hóa đơn hoặc số tiền cần đóng để tính chiết khấu toàn quốc.",
    VINFAST:
      "Khách hỏi voucher VinFast. Hỏi mệnh giá, hạn dùng và dòng xe áp dụng để báo giá nhanh.",
    VINMEC:
      "Khách hỏi voucher Vinmec. Hỏi loại gói/mệnh giá và hạn dùng để kiểm tra.",
    TRUST_PROCESS:
      "Khách hỏi quy trình/uy tín. Trấn an lịch sự, nêu quy trình rõ ràng, hỗ trợ toàn quốc.",
    LEAD:
      "Khách có ý định chốt đơn hoặc để lại thông tin. Xác nhận đã ghi nhận và báo Hải phản hồi trực tiếp ngay.",
    GENERAL:
      "Trả lời hữu ích và gợi ý ngắn 4 dịch vụ chính: VPoint, đóng học Vinschool, voucher VinFast, voucher Vinmec.",
  };

  return `${baseRole}\n${guide[intent] || guide.GENERAL}\nTin nhắn khách: "${text}"`;
}

async function callGemini(promptText) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || "").trim();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
    }),
  });

  const rawText = await response.text();
  if (!response.ok) {
    console.error("[Gemini] HTTP error:", response.status, rawText.slice(0, 400));
    throw new Error(`Gemini HTTP ${response.status}`);
  }

  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }

  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || ""
  );
}

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();
  return { url, key };
}

async function fetchBangGiaFallback() {
  const { url: supabaseUrl, key: supabaseKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseKey) return "";

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/bang_gia?select=*`, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
      },
    });
    if (!res.ok) {
      console.error("[Supabase] bang_gia HTTP:", res.status);
      return "";
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map((r) => `- ${r.ten || r.loai || "VPoint"}: ${r.gia ?? r.don_gia ?? ""}`)
      .join("\n");
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return "";
  }
}

async function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const { url: supabaseUrl, key: supabaseKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseKey) return false;

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(
        messageId
      )}&select=id&limit=1`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
        },
      }
    );
    if (!res.ok) return false;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function saveMessageLog(record) {
  const { url: supabaseUrl, key: supabaseKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseKey) return;

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/zalo_messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        Prefer: "return=minimal",
      },
      body: JSON.stringify(record),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error("[Supabase] insert zalo_messages HTTP:", res.status, errBody.slice(0, 200));
    }
  } catch (e) {
    console.error("[Supabase] insert zalo_messages failed:", e?.message || e);
  }
}

async function sendZaloMessage(chatId, text) {
  const botToken = (process.env.ZALO_TOKEN || "").trim();
  const apiBase = (process.env.ZALO_BOT_API_BASE || DEFAULT_ZALO_API_BASE)
    .trim()
    .replace(/\/+$/, "");

  if (!botToken || !chatId || !text) {
    console.warn("[Zalo] Skip send:", {
      hasToken: Boolean(botToken),
      hasChatId: Boolean(chatId),
      hasText: Boolean(text),
    });
    return false;
  }

  const url = `${apiBase}/bot${encodeURIComponent(botToken)}/sendMessage`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error("[Zalo] sendMessage HTTP:", res.status, errBody.slice(0, 400));
      return false;
    }
    return true;
  } catch (e) {
    console.error(
      "[Zalo] sendMessage network error:",
      apiBase,
      e?.cause?.code || e?.message || e
    );
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, service: "zalo-webhook" });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedSecret = (process.env.ZALO_WEBHOOK_SECRET || "").trim();
  const receivedSecret = (
    getHeader(req, "x-bot-api-secret-token") ||
    getHeader(req, "x-zalo-webhook-secret") ||
    ""
  ).trim();

  if (expectedSecret && receivedSecret !== expectedSecret) {
    console.warn("[Webhook] Secret mismatch");
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const payload = parseJsonBody(req);
  const { text, chatId, messageId, hasMedia } = extractZaloMessage(payload);

  if (!text && !hasMedia) {
    console.log("[Webhook] Ignored payload without text/media, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true });
  }

  if (await isDuplicateMessage(messageId)) {
    console.log("[Webhook] Duplicate message skipped:", messageId);
    return res.status(200).json({ ok: true, duplicate: true });
  }

  const intent = detectIntent(text, hasMedia);
  let replyText = "";

  if (intent === "MEDIA_RECEIPT") {
    replyText =
      "Mình đã nhận ảnh/tệp đính kèm. Hải sẽ kiểm tra hóa đơn/voucher và phản hồi lại ngay nhé!";
  } else {
    try {
      replyText = await callGemini(buildPromptByIntent(intent, text));
    } catch {
      if (intent === "VPOINT_PRICE") {
        const bangGia = await fetchBangGiaFallback();
        replyText = bangGia
          ? `Bảng giá VPoint hiện tại:\n${bangGia}\n\nBạn cần mua/bán số lượng bao nhiêu để chốt giá tốt nhé?`
          : "Hệ thống đang cập nhật bảng giá VPoint. Bạn nhắn số lượng cần mua/bán để Hải báo giá ngay nhé.";
      } else if (intent === "VINSCHOOL") {
        replyText =
          "Hải hỗ trợ đóng học phí Vinschool toàn quốc. Bạn gửi mã học sinh/hóa đơn hoặc số tiền cần đóng để báo chiết khấu nhé.";
      } else if (intent === "VINFAST") {
        replyText =
          "Mình nhận thu mua/bán voucher VinFast. Bạn gửi mệnh giá, hạn dùng và dòng xe áp dụng để báo giá sát nhất nhé.";
      } else if (intent === "VINMEC") {
        replyText =
          "Mình nhận thu mua/bán voucher Vinmec. Bạn gửi loại gói/mệnh giá và hạn dùng để kiểm tra nhé.";
      } else if (intent === "LEAD") {
        replyText = "Mình đã ghi nhận thông tin của bạn. Hải sẽ liên hệ lại trực tiếp ngay nhé.";
      } else {
        replyText =
          "Chào bạn, Hải hỗ trợ:\n1. Thu mua/bán VPoint\n2. Đóng học phí Vinschool\n3. Voucher VinFast\n4. Voucher Vinmec\nBạn cần mục nào nhắn mình nhé!";
      }
    }
  }

  let sent = false;
  try {
    sent = await sendZaloMessage(chatId, replyText);
  } catch (e) {
    console.error("[Zalo] unexpected send error:", e?.message || e);
  }

  await saveMessageLog({
    message_id: messageId || null,
    chat_id: chatId || "unknown",
    intent,
    msg_type: hasMedia && !text ? "media" : "text",
    user_text: text || "[media]",
    reply_text: replyText,
    sent,
  });

  return res.status(200).json({ ok: true, intent, sent });
}
