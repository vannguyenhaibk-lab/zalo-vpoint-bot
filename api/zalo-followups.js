// api/zalo-followups.js
import { isAuthorizedCron } from "../lib/core.js";
import { processFollowups } from "../lib/followups.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized cron" });
  }

  try {
    const result = await processFollowups();
    return res.status(200).json(result);
  } catch (e) {
    console.error("[Followups] fatal:", e?.message || e);
    return res.status(500).json({ ok: false, error: "Followup failed" });
  }
}
