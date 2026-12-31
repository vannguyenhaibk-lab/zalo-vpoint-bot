// lib/state.js
import { TIMEOUT, fetchWithTimeout, getSupabaseConfig } from "./core.js";

export const STAGE = {
  NONE: "NONE",
  SIDE_ASK: "SIDE_ASK",
  SELL_ASK_AMOUNT: "SELL_ASK_AMOUNT",
  SELL_QUOTED: "SELL_QUOTED",
  SELL_PRICE_ASK: "SELL_PRICE_ASK",
  SELL_COLLECT: "SELL_COLLECT",
  SELL_DONE: "SELL_DONE",
  BUY_ASK_PURPOSE: "BUY_ASK_PURPOSE",
  BUY_ASK_AMOUNT: "BUY_ASK_AMOUNT",
  BUY_QUOTED: "BUY_QUOTED",
  BUY_PRICE_ASK: "BUY_PRICE_ASK",
  RESUME: "RESUME",
  HANDOFF: "HANDOFF",
  CLOSED: "CLOSED",
};

// Sau 7 ngày không trao đổi, bot hỏi xác nhận trước khi tiếp tục.
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;

const ACTIVE = new Set([
  STAGE.SIDE_ASK,
  STAGE.SELL_ASK_AMOUNT,
  STAGE.SELL_QUOTED,
  STAGE.SELL_PRICE_ASK,
  STAGE.SELL_COLLECT,
  STAGE.BUY_ASK_PURPOSE,
  STAGE.BUY_ASK_AMOUNT,
  STAGE.BUY_QUOTED,
  STAGE.BUY_PRICE_ASK,
  STAGE.RESUME,
]);

export function isActive(stage) {
  return ACTIVE.has(stage);
}

export function emptyState(chatId) {
  return {
    exists: false,
    chat_id: chatId,
    side: null,
    stage: STAGE.NONE,
    quantity: null,
    price_interest: null,
    transaction_status: "open",
    last_question: null,
    collected: {},
    handoff_human: false,
    updated_at: null,
  };
}

export function freshState(chatId) {
  return { ...emptyState(chatId), exists: true };
}

export function isStale(st) {
  if (!st || !st.updated_at) return false;
  const t = new Date(st.updated_at).getTime();
  return !Number.isNaN(t) && Date.now() - t > STALE_MS;
}

// Đọc trạng thái khách. Lỗi mạng thì ném lỗi, không coi là khách mới (tránh làm mất luồng).
export async function loadState(chatId) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key || !chatId) return emptyState(chatId);

  const res = await fetchWithTimeout(
    `${url}/rest/v1/zalo_conversations?chat_id=eq.${encodeURIComponent(chatId)}` +
      `&select=chat_id,intent,quantity,price_interest,transaction_status,conversation_stage,` +
      `last_question,collected,handoff_human,updated_at&limit=1`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    TIMEOUT.supabase
  );
  if (!res.ok) throw new Error(`loadState HTTP ${res.status}`);

  const rows = await res.json();
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return emptyState(chatId);

  return {
    exists: true,
    chat_id: String(row.chat_id),
    side: row.intent || null,
    stage: row.conversation_stage || STAGE.NONE,
    quantity: row.quantity == null ? null : Number(row.quantity),
    price_interest: row.price_interest ?? null,
    transaction_status: row.transaction_status || "open",
    last_question: row.last_question || null,
    collected: row.collected && typeof row.collected === "object" ? row.collected : {},
    handoff_human: Boolean(row.handoff_human),
    updated_at: row.updated_at || null,
  };
}

// Lưu trạng thái (upsert theo chat_id). Không ghi đè handoff_human.
export async function saveState(st) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key || !st?.chat_id) return false;

  const body = [
    {
      chat_id: st.chat_id,
      intent: st.side ?? null,
      conversation_stage: st.stage,
      quantity: st.quantity ?? null,
      price_interest: st.price_interest ?? null,
      transaction_status: st.transaction_status || "open",
      last_question: st.last_question ?? null,
      collected: st.collected || {},
      updated_at: new Date().toISOString(),
    },
  ];

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_conversations?on_conflict=chat_id`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: key,
          Authorization: `Bearer ${key}`,
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(body),
      },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error("[State] saveState HTTP:", res.status, err.slice(0, 300));
      return false;
    }
    return true;
  } catch (e) {
    console.error("[State] saveState failed:", e?.message || e);
    return false;
  }
}
