// Server-side allowance for AI photo checks. Sessions come from the Appraze API's `sessions` table
// (64-hex bearer token, stored as SHA-256, expiry in milliseconds). See migrations/.

export const LIMITS = { free: 5, starter: 50, pro: 250, business: 1000 };
const HOLD_MS = 2 * 60 * 1000; // a reservation older than this belongs to a request that died

export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The signed-in user's id, or null. */
export async function userFor(db, authorization, now) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(authorization || "");
  if (!m) return null;
  const row = await db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?1 AND expires_at > ?2")
    .bind(await sha256Hex(m[1]), now).first();
  return row ? row.user_id : null;
}

/** The best unexpired entitlement. Only the server writes this table; clients cannot claim a plan. */
export async function planFor(db, userId, now) {
  const { results } = await db.prepare("SELECT plan FROM entitlements WHERE user_id = ?1 AND expires_at > ?2")
    .bind(userId, now).all();
  return results.reduce((best, r) => ((LIMITS[r.plan] || 0) > LIMITS[best] ? r.plan : best), "free");
}

// The model words "I could not tell" in several ways; none of them is a result worth charging for.
const NOTHING = /^(not (an? )?item|no item.*|unknown( (item|object))?|unidentified.*|unclear.*|none|n\/?a)?$/;
export const identified = (category) =>
  !NOTHING.test(String(category || "").toLowerCase().replace(/[_\-\s]+/g, " ").trim().replace(/[.!]+$/, ""));

export const monthOf = (now) => new Date(now).toISOString().slice(0, 7);

/**
 * Takes one check before the model runs. One INSERT does the counting and the taking, so simultaneous
 * requests cannot pass the limit. `key` identifies the photo, so a retry is never charged twice.
 * Returns "held" (this request must finish or release it), "paid" (already charged), "busy" or "full".
 */
export async function reserve(db, userId, key, limit, now) {
  const month = monthOf(now);
  await db.prepare("DELETE FROM ai_usage WHERE user_id = ?1 AND state = 'held' AND created_at <= ?2")
    .bind(userId, now - HOLD_MS).run();
  const taken = await db.prepare(
    "INSERT INTO ai_usage (user_id, month, request_key, state, created_at) " +
    "SELECT ?1, ?2, ?3, 'held', ?4 WHERE (SELECT COUNT(*) FROM ai_usage WHERE user_id = ?1 AND month = ?2) < ?5 " +
    "ON CONFLICT (user_id, month, request_key) DO NOTHING",
  ).bind(userId, month, key, now, limit).run();
  if (taken.meta.changes === 1) return "held";
  const row = await db.prepare("SELECT state FROM ai_usage WHERE user_id = ?1 AND month = ?2 AND request_key = ?3")
    .bind(userId, month, key).first();
  if (!row) return "full";
  return row.state === "done" ? "paid" : "busy";
}

export async function commit(db, userId, key, now) {
  await db.prepare("UPDATE ai_usage SET state = 'done' WHERE user_id = ?1 AND month = ?2 AND request_key = ?3")
    .bind(userId, monthOf(now), key).run();
}

/** A failed or empty analysis costs nothing. */
export async function release(db, userId, key, now) {
  await db.prepare("DELETE FROM ai_usage WHERE user_id = ?1 AND month = ?2 AND request_key = ?3 AND state = 'held'")
    .bind(userId, monthOf(now), key).run();
}

/** What the account has left this month, as the server counts it. */
export async function allowance(db, userId, now) {
  const limit = LIMITS[await planFor(db, userId, now)];
  const row = await db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ?1 AND month = ?2")
    .bind(userId, monthOf(now)).first();
  return { limit, remaining: Math.max(0, limit - row.n) };
}
