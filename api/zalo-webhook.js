// api/zalo-webhook.js
import {
  GREETING,
  TIMEOUT,
  enforcePronouns,
  ensureConversation,
  fetchWithTimeout,
  getHeader,
  getSupabaseConfig,
  logAndNotify,
  parseJsonBody,
  sendZaloMessage,
} from "../lib/core.js";

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';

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
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(
        messageId
      )}&select=id&limit=1`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) return false;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function fetchRecentChatHistory(chatId, limit = 10) {
  if (!chatId) return [];
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?chat_id=eq.${encodeURIComponent(
        chatId
      )}&select=intent,user_text,reply_text,created_at&order=created_at.desc&limit=${limit}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows.reverse() : [];
  } catch {
    return [];
  }
}

function findPreviousPriceQuote(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (
      row?.intent === "VPOINT_PRICE" &&
      row?.reply_text &&
      /90%|92%|93%|kiểm tra lại/i.test(row.reply_text)
    ) {
      return row.reply_text;
    }
  }
  return null;
}

// Hỗ trợ: "10k", "1.5k", "10,000", "10.000", "10000". Bỏ qua năm 1900-2100.
function extractVPointAmount(text) {
  let t = String(text || "").toLowerCase();

  t = t.replace(/(\d)[.,](?=\d{3}\b)/g, "$1"); // "10,000" / "10.000" -> "10000"
  t = t.replace(/,/g, "."); // "1,5k" -> "1.5k"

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
  if (/điểm|vpoint/.test(t) && extractVPointAmount(t) !== null) return "VPOINT_PRICE";
  if (/vinschool|học phí|đóng học|biên lai/.test(t)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|vf\s*\d/.test(t)) return "VINFAST";
  if (/vinmec|gói khám|khám bệnh|thẻ sức khỏe/.test(t)) return "VINMEC";
  if (/uy tín|an toàn|cách giao dịch|quy trình|chuyển khoản/.test(t)) return "TRUST_PROCESS";
  if (/chốt|bán|mua|cần gấp|0\d{8,10}/.test(t)) return "LEAD";

  const lastRow = history?.[history.length - 1];
  const lastWasAskVPoint =
    (lastRow?.intent === "VPOINT_PRICE" || lastRow?.intent === "FOLLOWUP_1") &&
    /bao nhiêu vpoint|bao nhiêu điểm|vinclub/i.test(lastRow?.reply_text || "");

  if (lastWasAskVPoint && extractVPointAmount(t) !== null) {
    return "VPOINT_PRICE";
  }

  return "GENERAL";
}

function buildDeterministicVPointReply(text, history) {
  const amount = extractVPointAmount(text);
  const previousQuote = findPreviousPriceQuote(history);
  const isFirstMessage = !Array.isArray(history) || history.length === 0;

  if (!amount) {
    const ask =
      "Anh/chị đang có bao nhiêu VPoint ạ? Anh/chị chụp giúp em ảnh màn hình VinClub để đối chiếu nhé.";
    return isFirstMessage ? `${GREETING}\n\n${ask}` : ask;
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
      `${currentQuoteLine} Anh/chị gửi thêm ảnh VinClub (nếu có) để em chốt giao dịch nhé.`
    );
  }

  return `${currentQuoteLine} Anh/chị chụp giúp em ảnh VinClub để xác nhận thêm nhé.`;
}

// Kiểm tra câu Gemini giữ đúng tỷ lệ và số lượng, không có số lạ.
function isPriceReplyConsistent(geminiText, amount, rateLabel) {
  if (!geminiText || !amount) return false;
  if (!geminiText.includes(rateLabel)) return false;
  const numbers = (geminiText.match(/\d[\d.,]*/g) || []).map((n) =>
    n.replace(/[.,]/g, "")
  );
  return numbers.includes(String(amount));
}

async function callGemini(promptText) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || "").trim();
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
      }),
    },
    TIMEOUT.gemini
  );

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

async function handleMessage({ text, chatId, messageId, msgType, hasMedia }) {
  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
  ]);

  if (isDuplicate) return { duplicate: true };

  const isFirstMessage = history.length === 0;
  const intent = detectIntent(text, hasMedia, history);
  let replyText = "";

  if (intent === "MEDIA_RECEIPT") {
    replyText =
      "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị nhắn giúp em số lượng VPoint cụ thể để em báo giá chuẩn ngay nhé!";
  } else if (intent === "VPOINT_PRICE") {
    const amount = extractVPointAmount(text);
    const deterministicReply = buildDeterministicVPointReply(text, history);

    if (!amount || amount > 100000) {
      replyText = deterministicReply;
    } else {
      const rateLabel = amount >= 10000 ? "92%" : "90%";
      try {
        const prompt =
          `Bạn là trợ lý Zalo của A Hải. Diễn đạt lại ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt đúng nội dung sau. ` +
          `${PRONOUN_RULE} KHÔNG liệt kê bảng giá tổng. ` +
          `Bắt buộc giữ nguyên số lượng và phần trăm, không thêm số nào khác:\n` +
          `${deterministicReply}\n` +
          `Tin nhắn khách: "${text}"`;
        const geminiText = await callGemini(prompt);
        replyText =
          geminiText && isPriceReplyConsistent(geminiText, amount, rateLabel)
            ? geminiText
            : deterministicReply;
      } catch {
        replyText = deterministicReply;
      }
    }
  } else {
    const recentContext = history
      .slice(-3)
      .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
      .join("\n");

    try {
      const prompt =
        `Bạn là trợ lý VPoint của A Hải. Trả lời ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt. ` +
        `${PRONOUN_RULE} ` +
        (isFirstMessage
          ? `Đây là tin nhắn đầu tiên, hãy mở đầu bằng đúng câu: "${GREETING}"\n`
          : "") +
        (recentContext ? `Ngữ cảnh gần đây:\n${recentContext}\n` : "") +
        `Tin nhắn hiện tại của khách: "${text}"`;
      replyText =
        (await callGemini(prompt)) ||
        "Dạ em đã nhận tin nhắn, A Hải sẽ phản hồi anh/chị ngay nhé.";
    } catch {
      replyText =
        "Dạ em đã nhận tin nhắn, hệ thống đang tạm gián đoạn nên A Hải sẽ phản hồi anh/chị ngay.";
    }
  }

  replyText = enforcePronouns(replyText);
  const sent = await sendZaloMessage(chatId, replyText);

  await ensureConversation(chatId);
  await logAndNotify({
    message_id: messageId || null,
    chat_id: chatId,
    intent,
    msg_type: msgType,
    user_text: text || "[MEDIA]",
    reply_text: replyText,
    sent,
  });

  return { intent, sent };
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, service: "zalo-webhook" });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedSecret = (process.env.ZALO_WEBHOOK_SECRET || "").trim();
  if (!expectedSecret) {
    console.error("[Webhook] ZALO_WEBHOOK_SECRET not configured");
    return res.status(500).json({ ok: false, error: "Webhook secret not configured" });
  }

  const receivedSecret = (
    getHeader(req, "x-bot-api-secret-token") ||
    getHeader(req, "x-zalo-webhook-secret") ||
    ""
  ).trim();

  if (receivedSecret !== expectedSecret) {
    console.warn("[Webhook] Secret mismatch");
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const payload = parseJsonBody(req);
  const parsed = extractZaloMessage(payload);

  if (!parsed.chatId) {
    console.log("[Webhook] Ignored payload without chatId, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true, reason: "missing_chat_id" });
  }

  console.log("[Webhook] incoming chatId:", parsed.chatId);

  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  if (adminId && parsed.chatId === adminId) {
    return res.status(200).json({ ok: true, ignored: true, reason: "admin" });
  }

  if (!parsed.text && !parsed.hasMedia) {
    console.log("[Webhook] Ignored payload without text/media");
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const result = await handleMessage(parsed);
    return res.status(200).json({ ok: true, ...result });
  } catch (e) {
    // Trả 200 để Zalo không gửi lại liên tục khi lỗi nội bộ. Lỗi đã được ghi log.
    console.error("[Webhook] handler failed:", e?.message || e);
    return res.status(200).json({ ok: true, error: "internal" });
  }
}
