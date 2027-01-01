// api/price-timeout.js
// Gọi mỗi 1 phút (qua cron-job.org miễn phí hoặc Netlify Scheduled Function)
// để tự động gửi giá mặc định cho khách đã chờ anh Hải quá 3 phút.
import { flushTimedOutQuotes } from "./zalo-webhook.js";

export default async function handler(req, res) {
  const expected = (process.env.CRON_SECRET || process.env.ZALO_WEBHOOK_SECRET || "").trim();
  const got = String(
    req.headers?.["x-cron-secret"] ||
      req.headers?.get?.("x-cron-secret") ||
      req.query?.secret ||
      ""
  ).trim();

  if (expected && got !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  try {
    const processed = await flushTimedOutQuotes();
    return res.status(200).json({ ok: true, count: processed.length, processed });
  } catch (e) {
    console.error("[price-timeout] failed:", e?.message || e);
    return res.status(500).json({ ok: false, error: e?.message || "internal" });
  }
}
