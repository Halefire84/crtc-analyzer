// Turns a Google Play subscription into an entitlement. Ported from Appraze-ai api/purchase_verification.py.
// The plan comes from Google's answer for the token, never from the client. Needs the secret
// PLAY_SERVICE_ACCOUNT (the service account's JSON); without it every request is refused.
import { sha256Hex } from "./quota.js";

const PACKAGE = "com.crtc.appraze";
const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + PACKAGE;
const SKUS = {
  appraze_starter_monthly: "starter",
  appraze_pro_monthly: "pro",
  appraze_business_monthly: "business",
  appraze_enterprise_monthly: "business", // legacy, no longer sold
};
// The token goes into a URL called with our service account, so nothing that could change the path.
const TOKEN = /^[A-Za-z0-9._-]{10,4096}$/;
// Cancelled keeps access until the paid period ends; on hold, paused, pending and expired do not.
const PAID_STATES = new Set(["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"]);

export class PlayError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64json = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

async function accessToken(secret, fetcher, now) {
  let account;
  try { account = JSON.parse(secret); } catch { account = null; }
  if (!account?.client_email || !account?.private_key) throw new PlayError(503, "purchase verification is not configured");
  const der = Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const iat = Math.floor(now / 1000);
  const unsigned = b64json({ alg: "RS256", typ: "JWT" }) + "." + b64json({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 600,
  });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + b64url(signature) }).toString(),
  });
  const token = r.ok ? (await r.json()).access_token : null;
  if (!token) throw new PlayError(503, "Google did not accept the service account");
  return token;
}

const SESSION_MS = 30 * 86400000;
const SESSIONS_PER_PURCHASE = 3; // phone, tablet, reinstall; a copied token shares one count, it cannot add to it

/** A bearer token for a buyer without an account. Stored as a hash, like the account sessions. */
export async function purchaseSession(db, userId, expiresAt, now) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(await sha256Hex(token), userId, now, Math.min(expiresAt, now + SESSION_MS)).run();
  await db.prepare(
    "DELETE FROM sessions WHERE user_id = ?1 AND token_hash NOT IN " +
    "(SELECT token_hash FROM sessions WHERE user_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
  ).bind(userId, SESSIONS_PER_PURCHASE).run();
  return token;
}

/**
 * Checks `token` with Google and records the result. Call again on each app start: a renewal moves the expiry,
 * a refund or lapse ends it. `userId` is the signed-in account, or null for a buyer without one, who is then
 * known by the purchase itself. Returns { userId, plan, expiresAt, renews }.
 */
export async function verifyPlay(env, userId, sku, token, now, fetcher = fetch) {
  if (!Object.hasOwn(SKUS, sku) || typeof token !== "string" || !TOKEN.test(token)) throw new PlayError(400, "bad purchase");
  if (!env.PLAY_SERVICE_ACCOUNT) throw new PlayError(503, "purchase verification is not configured");
  const ref = await sha256Hex("play:" + token);
  const owner = await env.DB.prepare("SELECT user_id FROM entitlements WHERE purchase_ref = ?1 AND user_id IN (SELECT id FROM users)").bind(ref).first();
  if (userId && owner && owner.user_id !== userId) throw new PlayError(409, "this purchase belongs to another account");

  const bearer = await accessToken(env.PLAY_SERVICE_ACCOUNT, fetcher, now);
  const get = async (path) => {
    const r = await fetcher(API + path, { headers: { authorization: "Bearer " + bearer } });
    if (r.status === 400 || r.status === 404 || r.status === 410) throw new PlayError(402, "Google Play does not recognise this purchase");
    if (!r.ok) throw new PlayError(503, "Google Play could not be reached"); // keeps what was recorded before
    return r.json();
  };
  const bought = await get("/purchases/subscriptionsv2/tokens/" + token);
  const line = (bought.lineItems || []).find((l) => l.productId === sku);
  const expiresAt = Date.parse(line?.expiryTime || "");
  let active = line && PAID_STATES.has(bought.subscriptionState) && expiresAt > now;
  if (active) {
    const voided = await get("/purchases/voidedpurchases?type=1&maxResults=1000");
    active = !(voided.voidedPurchases || []).some((v) => v.purchaseToken === token);
  }
  if (!active) {
    await env.DB.prepare("UPDATE entitlements SET expires_at = 0 WHERE purchase_ref = ?1").bind(ref).run();
    throw new PlayError(402, "this subscription is not active");
  }
  if (!userId) {
    // Keep the same identity (and month's count) across restores and plan changes. Holding the token is the only
    // proof a buyer without an account has, so it can never open a real account.
    const prior = owner || (bought.linkedPurchaseToken && await env.DB.prepare(
      "SELECT user_id FROM entitlements WHERE purchase_ref = ?1 AND user_id IN (SELECT id FROM users)",
    ).bind(await sha256Hex("play:" + bought.linkedPurchaseToken)).first());
    if (prior && !prior.user_id.startsWith("play-")) throw new PlayError(409, "sign in to the account that holds this purchase");
    userId = prior ? prior.user_id : "play-" + ref.slice(0, 32);
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?1, ?2, ?3)")
      .bind(userId, userId + "@purchase.invalid", now).run();
  }
  // An upgrade or downgrade arrives as a new token naming the one it replaces; the old one stops counting now.
  if (bought.linkedPurchaseToken) {
    await env.DB.prepare("UPDATE entitlements SET expires_at = 0 WHERE purchase_ref = ?1")
      .bind(await sha256Hex("play:" + bought.linkedPurchaseToken)).run();
  }
  // One statement, so two accounts presenting the same new purchase at once cannot both get it.
  const saved = await env.DB.prepare(
    "INSERT INTO entitlements (user_id, source, plan, expires_at, purchase_ref) VALUES (?1, 'play', ?2, ?3, ?4) " +
    "ON CONFLICT (purchase_ref) DO UPDATE SET user_id = excluded.user_id, plan = excluded.plan, expires_at = excluded.expires_at " +
    // A deleted account releases its purchase, so the buyer can restore it on a new one.
    "WHERE entitlements.user_id = excluded.user_id OR entitlements.user_id NOT IN (SELECT id FROM users)",
  ).bind(userId, SKUS[sku], expiresAt, ref).run();
  if (saved.meta.changes !== 1) throw new PlayError(409, "this purchase belongs to another account");
  // Cancelled means paid up to expiresAt and not renewing; an expired or refunded purchase is refused above.
  return { userId, plan: SKUS[sku], expiresAt, renews: bought.subscriptionState !== "SUBSCRIPTION_STATE_CANCELED" };
}
