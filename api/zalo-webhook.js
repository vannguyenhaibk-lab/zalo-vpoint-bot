// api/zalo-webhook.js
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const DEFAULT_ZALO_API_BASE = "https://bot-api.zaloplatforms.com";
const FOLLOWUP_DELAY_MS = 30 * 60 * 1000;
const FOLLOWUP_30D_MS = 30 * 24 * 60 * 60 * 1000;
const MONTHLY_REMINDER_TEXT = "Em vẫn thu vpoint nhé. Có vpoint báo em";
const GREETING = "Chào anh chị! Em là trợ lý VPoint của A Hải. Em có thể giúp gì cho anh chị?";

const TIMEOUT = {
  supabase: 4000,
  gemini: 6000,
  zalo: 6000,
  followupQuery: 6000,
};

// Quy định xưng hô: bot luôn xưng "em", gọi khách là "anh/chị".
// Mọi nội dung gửi đi đều qua hàm này để sửa cách xưng sai nếu có.
function enforcePronouns(text) {
  const fix = (match, _p1, offset, whole) => {
    const replacement = /^[A-ZÀ-Ỹ]/.test(match) ? "Anh/Chị" : "anh/chị";
    return replacement;
  };
  return String(text || "")
    .replace(/(?<![\p{L}])(bạn|bác)(?![\p{L}])/giu, fix)
    .replace(/(?<![\p{L}])(mình|tôi)(?![\p{L}])/giu, (m) =>
      /^[A-ZÀ-Ỹ]/.test(m) ? "Em" : "em"
    );
}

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

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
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

async function fetchBangGiaRows() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/bang_gia?select=*`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      console.error("[Supabase] bang_gia HTTP:", res.status);
      return [];
    }
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return [];
  }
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

// Tách số lượng VPoint. Hỗ trợ: "10k", "1.5k", "10,000", "10.000", "10000".
// Bỏ qua năm (1900-2100).
function extractVPointAmount(text) {
  let t = String(text || "").toLowerCase();

  t = t.replace(/(\d)[.,](?=\d{3}\b)/g, "$1"); // "10,000" / "10.000" -> "10000"
  t = t.replace(/,/g, ".");                    // "1,5k" -> "1.5k"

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
    (lastRow?.intent === "VPOINT_PRICE" || lastRow?.intent === "FOLLOWUP_1") &&
    /bao nhiêu vpoint|bao nhiêu điểm|vinclub/i.test(lastRow?.reply_text || "");

  if (lastWasAskVPoint && extractVPointAmount(t) !== null) {
    return "VPOINT_PRICE";
  }

  return "GENERAL";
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

// Kiểm tra câu Gemini viết lại có đúng tỷ lệ và số lượng, không có số lạ.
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
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY");
  }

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

// Quy định chung cho mọi prompt gửi Gemini.
const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';

async function sendZaloMessage(chatId, rawText) {
  const text = enforcePronouns(rawText);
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
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
      },
      TIMEOUT.zalo
    );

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
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: key,
          Authorization: `Bearer ${key}`,
          Prefer: "return=minimal",
        },
        body: JSON.stringify(record),
      },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error("[Supabase] saveMessageLog HTTP:", res.status, err.slice(0, 300));
    }
  } catch (e) {
    console.error("[Supabase] saveMessageLog failed:", e?.message || e);
  }
}

// Cron phải có CRON_SECRET. Thiếu secret thì từ chối, không mở cho mọi người.
function isAuthorizedCron(req) {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) return false;

  const authHeader = getHeader(req, "authorization").trim();
  const customHeader = getHeader(req, "x-cron-secret").trim();
  return authHeader === `Bearer ${cronSecret}` || customHeader === cronSecret;
}

async function processFollowups() {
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
    // chatRows đang ở thứ tự mới -> cũ, nên ordered là cũ -> mới.
    const ordered = chatRows.slice().reverse();
    const last = ordered[ordered.length - 1];
    if (!last?.created_at) continue;

    const lastTime = new Date(last.created_at).getTime();
    if (Number.isNaN(lastTime)) continue;
    const elapsed = now - lastTime;

    // Đã gửi nhắc 30 ngày trong chu kỳ hiện tại chưa (chu kỳ kết thúc khi khách nhắn lại).
    const hasSent30dInCurrentCycle = (() => {
      for (let i = ordered.length - 1; i >= 0; i--) {
        const r = ordered[i];
        if (r.intent === "FOLLOWUP_30D") return true;
        if (r.user_text && !String(r.user_text).startsWith("[AUTO_FOLLOWUP_")) {
          return false;
        }
      }
      return false;
    })();

    if (elapsed >= FOLLOWUP_30D_MS && !hasSent30dInCurrentCycle) {
      const sent = await sendZaloMessage(chatId, MONTHLY_REMINDER_TEXT);
      await saveMessageLog({
        message_id: `followup30d_${chatId}_${Math.floor(now / 86400000)}`,
        chat_id: chatId,
        intent: "FOLLOWUP_30D",
        msg_type: "system_followup",
        user_text: "[AUTO_FOLLOWUP_30D]",
        reply_text: enforcePronouns(MONTHLY_REMINDER_TEXT),
        sent,
      });
      if (sent) sent30d++;
      continue;
    }

    if (last.intent === "FOLLOWUP_2" || last.intent === "FOLLOWUP_30D") continue;
    if (elapsed < FOLLOWUP_DELAY_MS) continue;

    const lastReply = String(last.reply_text || "");
    const askedVPoint =
      last.intent === "VPOINT_PRICE" &&
      /bao nhiêu vpoint|vinclub/i.test(lastReply) &&
      !/(90%|92%|trên 100k)/i.test(lastReply);

    if (askedVPoint) {
      const replyText = "Dạ anh/chị có bao nhiêu VPoint ạ?";
      const sent = await sendZaloMessage(chatId, replyText);
      await saveMessageLog({
        message_id: `followup1_${chatId}_${Math.floor(now / 60000)}`,
        chat_id: chatId,
        intent: "FOLLOWUP_1",
        msg_type: "system_followup",
        user_text: "[AUTO_FOLLOWUP_1]",
        reply_text: enforcePronouns(replyText),
        sent,
      });
      if (sent) sent30m++;
      continue;
    }

    if (last.intent === "FOLLOWUP_1") {
      if (bangGiaRows === null) bangGiaRows = await fetchBangGiaRows();
      const replyText = buildFullPriceTableMessage(bangGiaRows);
      const sent = await sendZaloMessage(chatId, replyText);
      await saveMessageLog({
        message_id: `followup2_${chatId}_${Math.floor(now / 60000)}`,
        chat_id: chatId,
        intent: "FOLLOWUP_2",
        msg_type: "system_followup",
        user_text: "[AUTO_FOLLOWUP_2]",
        reply_text: enforcePronouns(replyText),
        sent,
      });
      if (sent) sent30m++;
    }
  }

  return { ok: true, checked: byChat.size, sent: sent30m + sent30d, sent30m, sent30d };
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const reqUrl = new URL(req.url || "/", "http://localhost");
    const action = req.query?.action || reqUrl.searchParams.get("action") || "";

    if (action === "followups") {
      if (!isAuthorizedCron(req)) {
        return res.status(401).json({ ok: false, error: "Unauthorized cron" });
      }
      const result = await processFollowups();
      return res.status(200).json(result);
    }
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
  const { text, chatId, messageId, msgType, hasMedia } = extractZaloMessage(payload);

  if (!chatId) {
    console.log("[Webhook] Ignored payload without chatId, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true, reason: "missing_chat_id" });
  }

  if (!text && !hasMedia) {
    console.log("[Webhook] Ignored payload without text/media, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true });
  }

  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
  ]);

  if (isDuplicate) {
    return res.status(200).json({ ok: true, duplicate: true });
  }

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
