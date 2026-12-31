// api/zalo-webhook.js
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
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

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();
  return { url, key };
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
    data?.id ??
    payload?.message_id ??
    payload?.event_id ??
    "";

  const attachments = Array.isArray(messageObj?.attachments)
    ? messageObj.attachments
    : Array.isArray(data?.attachments)
      ? data.attachments
      : [];

  const msgType = String(
    messageObj?.msg_type || data?.msg_type || payload?.event_name || "text"
  ).toLowerCase();

  const hasMedia =
    attachments.length > 0 || /photo|image|sticker|file|media|audio|video/.test(msgType);

  return {
    text: String(text || "").trim(),
    chatId: String(chatId || "").trim(),
    messageId: String(messageId || "").trim(),
    msgType,
    hasMedia,
  };
}

async function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return false;

  try {
    const res = await fetch(
      `${url}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(
        messageId
      )}&select=id&limit=1`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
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

async function fetchRecentChatHistory(chatId, limit = 6) {
  if (!chatId) return [];
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetch(
      `${url}/rest/v1/zalo_messages?chat_id=eq.${encodeURIComponent(
        chatId
      )}&select=intent,user_text,reply_text,created_at&order=created_at.desc&limit=${limit}`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows.reverse() : [];
  } catch {
    return [];
  }
}

// Tìm báo giá VPoint gần nhất do bot gửi trước đó (dựa vào intent và có ký hiệu %).
function findPreviousPriceQuote(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (row?.intent === "VPOINT_PRICE" && row?.reply_text && /%/.test(row.reply_text)) {
      return row.reply_text;
    }
  }
  return null;
}

// Tách số lượng VPoint từ tin nhắn. Heuristic: bỏ qua năm (1900-2100) và số quá dài.
function extractVPointAmount(text) {
  const t = String(text || "").toLowerCase().replace(/,/g, ".");

  const kMatch = t.match(/(\d+(?:\.\d+)?)\s*(k|nghìn|ngàn)\b/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const numMatches = t.match(/\b\d{3,7}\b/g) || [];
  for (const raw of numMatches) {
    const val = parseInt(raw, 10);
    const isYear = raw.length === 4 && val >= 1900 && val <= 2100;
    if (isYear) continue;
    if (val >= 1000) return val;
  }
  return null;
}

function detectIntent(text, hasMedia, history) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";
  const t = String(text || "").toLowerCase();

  if (/vpoint|điểm vin|tỷ giá|bảng giá|thu mua|vinclub|giá/.test(t)) return "VPOINT_PRICE";
  if (/vinschool|học phí|đóng học|biên lai/.test(t)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|vf\s*\d/.test(t)) return "VINFAST";
  if (/vinmec|gói khám|khám bệnh|thẻ sức khỏe/.test(t)) return "VINMEC";
  if (/uy tín|an toàn|cách giao dịch|quy trình|chuyển khoản/.test(t)) return "TRUST_PROCESS";
  if (/chốt|bán|mua|cần gấp|0\d{8,10}/.test(t)) return "LEAD";

  const lastRow = history?.[history.length - 1];
  const lastWasAskVPoint =
    lastRow?.intent === "VPOINT_PRICE" &&
    /bao nhiêu vpoint|vinclub/i.test(lastRow?.reply_text || "");

  if (lastWasAskVPoint && extractVPointAmount(t) !== null) {
    return "VPOINT_PRICE";
  }

  return "GENERAL";
}

async function fetchBangGiaFallback() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return "";

  try {
    const res = await fetch(`${url}/rest/v1/bang_gia?select=*`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
    });
    if (!res.ok) {
      console.error("[Supabase] bang_gia HTTP:", res.status);
      return "";
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map(
        (r) =>
          `- ${r.hang_muc || r.ten || r.loai || "VPoint"}: ${
            r.chi_tiet ?? r.gia ?? r.don_gia ?? ""
          }`
      )
      .join("\n");
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return "";
  }
}

function buildDeterministicVPointReply(text, history, bangGiaDb) {
  const amount = extractVPointAmount(text);
  const previousQuote = findPreviousPriceQuote(history);

  if (!amount) {
    return (
      "Dạ bạn đang có bao nhiêu VPoint ạ? Nếu được bạn chụp giúp mình ảnh màn hình VinClub để dễ đối chiếu nhé." +
      (bangGiaDb
        ? `\nBảng giá tham khảo hiện tại:\n${bangGiaDb}`
        : "\n(Từ 10k trở lên giá 92%, dưới 10k giá 90%.)")
    );
  }

  if (amount > 100000) {
    return `Dạ với số lượng ${amount.toLocaleString(
      "vi-VN"
    )} VPoint (trên 100k), để em kiểm tra lại rồi em báo ngay cho anh/chị ạ.`;
  }

  const rateLabel = amount >= 10000 ? "92%" : "90%";
  const currentQuoteLine = `Với ${amount.toLocaleString(
    "vi-VN"
  )} VPoint, mức giá hiện tại là ${rateLabel} ạ.`;

  if (previousQuote) {
    const compactOld = previousQuote.replace(/\s+/g, " ").trim().slice(0, 220);
    return (
      `Dạ giá vẫn chưa thay đổi gì ạ. Báo giá cũ của anh/chị trước đó: "${compactOld}".\n` +
      `${currentQuoteLine} Anh/chị gửi thêm ảnh VinClub (nếu có) để chốt giao dịch nhé.`
    );
  }

  return `${currentQuoteLine} Anh/chị chụp giúp mình ảnh VinClub để xác nhận thêm nhé.`;
}

// Kiểm tra câu Gemini viết lại có giữ đúng số lượng và phần trăm không.
function isPriceReplyConsistent(geminiText, amount, rateLabel) {
  if (!geminiText || !amount) return false;
  if (!geminiText.includes(rateLabel)) return false;
  const digitsOnly = geminiText.replace(/\D/g, "");
  return digitsOnly.includes(String(amount));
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

  const candidate = data?.candidates?.[0];
  // Bỏ qua câu bị cắt (ví dụ MAX_TOKENS) để không gửi nội dung dang dở.
  if (candidate?.finishReason && candidate.finishReason !== "STOP") {
    console.warn("[Gemini] finishReason:", candidate.finishReason);
    return "";
  }

  return (
    candidate?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || ""
  );
}

async function sendZaloMessage(chatId, text) {
  const botToken = (process.env.ZALO_BOT_TOKEN || process.env.ZALO_TOKEN || "").trim();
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

async function saveMessageLog(record) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return;

  try {
    const res = await fetch(`${url}/rest/v1/zalo_messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: "return=minimal",
      },
      body: JSON.stringify(record),
    });
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error("[Supabase] saveMessageLog HTTP:", res.status, err.slice(0, 300));
    }
  } catch (e) {
    console.error("[Supabase] saveMessageLog failed:", e?.message || e);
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
  const { text, chatId, messageId, msgType, hasMedia } = extractZaloMessage(payload);

  if (!chatId) {
    console.log("[Webhook] Ignored payload without chatId, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true, reason: "missing_chat_id" });
  }

  if (!text && !hasMedia) {
    console.log("[Webhook] Ignored payload without text/media, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true });
  }

  // Chạy song song kiểm tra trùng tin và lấy lịch sử để giảm độ trễ.
  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 6),
  ]);

  if (isDuplicate) {
    return res.status(200).json({ ok: true, duplicate: true });
  }

  const intent = detectIntent(text, hasMedia, history);
  let replyText = "";

  if (intent === "MEDIA_RECEIPT") {
    replyText =
      "Mình đã nhận ảnh VinClub/tệp đính kèm. Bạn nhắn giúp mình số lượng VPoint cụ thể để mình báo giá chuẩn ngay nhé!";
  } else if (intent === "VPOINT_PRICE") {
    const bangGia = await fetchBangGiaFallback();
    const deterministicReply = buildDeterministicVPointReply(text, history, bangGia);
    const amount = extractVPointAmount(text);
    const rateLabel = amount && amount >= 10000 ? "92%" : "90%";

    try {
      const prompt =
        `Bạn là trợ lý Zalo của Hải. Diễn đạt lại ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt đúng nội dung sau. ` +
        `Bắt buộc giữ nguyên số lượng và phần trăm, không thêm số nào khác:\n` +
        `${deterministicReply}\n` +
        `Tin nhắn khách: "${text}"`;
      const geminiText = await callGemini(prompt);

      const useGemini =
        !amount || amount > 100000 || isPriceReplyConsistent(geminiText, amount, rateLabel);
      replyText = useGemini && geminiText ? geminiText : deterministicReply;
    } catch {
      replyText = deterministicReply;
    }
  } else {
    const recentContext = history
      .slice(-3)
      .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
      .join("\n");

    try {
      const prompt =
        `Bạn là trợ lý VPoint của Hải. Trả lời ngắn gọn, tự nhiên bằng tiếng Việt.\n` +
        (recentContext ? `Ngữ cảnh gần đây:\n${recentContext}\n` : "") +
        `Tin nhắn hiện tại của khách: "${text}"`;
      replyText =
        (await callGemini(prompt)) || "Mình đã nhận tin nhắn, Hải sẽ phản hồi lại ngay nhé.";
    } catch {
      replyText =
        "Mình đã nhận tin nhắn, hệ thống đang tạm gián đoạn nên sẽ phản hồi lại ngay.";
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
    chat_id: chatId,
    intent,
    msg_type: msgType,
    user_text: text || "[MEDIA]",
    reply_text: replyText,
    sent,
  });

  return res.status(200).json({ ok: true, intent, sent });
}
