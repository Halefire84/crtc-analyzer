// CRTC Analyzer v0.1 — photo → honest price range, never a hallucinated number.
//
// Pipeline: verify input → rate-limit → vision model identifies ONLY (no price field)
// → eBay Browse (only when credentials are set) → deterministic range from live
// asking prices → range-only output, honestly labeled.
//
// Model output schema (model may NOT return any price):
//   { category, attribution_guess, material[], condition, confidence, next_shots[], notes }
//
// Result schema returned to caller:
//   { ok, item:{...}, result: {
//       kind: "asking_price_range" | "identification_only",
//       low, high,            // only when comps exist; asking prices, not sold
//       comps: { count, median, iqr_low, iqr_high, source_urls[], oldest_iso, newest_iso },
//       confidence,
//       professional_appraisal_recommended,
//       label: "Estimate from currently listed items. Not a sold-price check. Not an appraisal.",
//   } }

const MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const LABEL =
  "Estimate from currently listed items. Not a sold-price check. Not an appraisal or guarantee.";

// ---------- prompts ----------

const SYSTEM = `You are an identification engine for resellers. Look at the photo and return ONE JSON
object. You are NOT allowed to output any price, value, worth, cost, dollar amount, or estimate.
Identify only. Fields:
{
  "identified": "true only if you can say what the item is; false if you cannot",
  "category": "short noun phrase, e.g. 'mid-century teak sideboard'",
  "attribution_guess": "maker/brand/pattern guess or empty string; prefix with 'uncertain:' if unsure",
  "material": ["list of visible materials, e.g. teak, brass, stoneware; empty list if unsure"],
  "condition": "one of: excellent|good|fair|poor|unknown; plus a short note in 'condition_note'",
  "condition_note": "what you see: scratches, wear, repairs, missing pieces, label/stamp visible, etc.",
  "confidence": "number 0..1, how sure the identification is",
  "next_shots": ["up to 3 specific photos that would improve identification, e.g. 'underside for maker mark'"],
  "notes": "one sentence, no prices, no valuation"
}
If the photo is not a resellable item, set category="not_an_item" and confidence accordingly.
Return JSON only. No prose. No price. No markdown.`;

// ---------- utilities ----------

function bad(status, msg) {
  return new Response(JSON.stringify({ ok: false, error: msg }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ok(body) {
  return new Response(JSON.stringify({ ok: true, ...body }), {
    headers: { "content-type": "application/json" },
  });
}

function stripPrices(obj) {
  if (obj == null || typeof obj !== "object") return obj;
  const BANNED = /price|value|worth|cost|dollar|usd|amount|estimate|fee|sold/i;
  if (Array.isArray(obj)) return obj.map(stripPrices);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (BANNED.test(k)) continue; // drop any price-ish field the model tried to add
    out[k] = stripPrices(v);
  }
  return out;
}

function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  // remove markdown fences
  t = t.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  // find first complete JSON object; tolerate leading prose
  let start = -1;
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== "{") continue;
    if (start < 0) start = i;
  }
  // simpler: take first { .. last } span that parses; scan progressively
  const first = t.indexOf("{");
  if (first < 0) return null;
  for (let end = t.length; end > first + 1; end--) {
    if (t[end - 1] !== "}") continue;
    try { return JSON.parse(t.slice(first, end)); } catch { /* keep shrinking */ }
  }
  // last-resort: first { to last } span
  const last = t.lastIndexOf("}");
  if (last <= first) return null;
  try { return JSON.parse(t.slice(first, last + 1)); } catch { return null; }
}

function clampConfidence(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

// ---------- rate limiting (in-memory per isolate; replace with KV for durability) ----------

const buckets = new Map(); // key -> { day, count }
const DAILY_PER_DEVICE = Number(globalThis.process?.env?.ANALYZER_DAILY_LIMIT || 20);

function rateLimit(env, key, limit = DAILY_PER_DEVICE) {
  const cap = Number(env.ANALYZER_DAILY_LIMIT || limit);
  const day = new Date().toISOString().slice(0, 10);
  const b = buckets.get(key);
  if (!b || b.day !== day) {
    buckets.set(key, { day, count: 1 });
    return true;
  }
  if (b.count >= cap) return false;
  b.count += 1;
  return true;
}

// ---------- eBay Browse comps (optional; requires credentials) ----------

async function ebayToken(env) {
  const id = env.EBAY_CLIENT_ID, sec = env.EBAY_CLIENT_SECRET;
  if (!id || !sec) return null;
  const auth = btoa(`${id}:${sec}`);
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    scope: "https://api.ebay.com/oauth/api_scope",
  });
  const r = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: body,
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j.access_token || null;
}

function median(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function quantile(xs, q) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

async function ebayComps(env, query, fallbackQuery) {
  const token = await ebayToken(env);
  if (!token) return null;

  // Try primary query first
  let items = [];
  let usedFallback = false;
  if (query) {
    const url = new URL("https://api.ebay.com/buy/browse/v1/item_summary/search");
    url.searchParams.set("q", query);
    url.searchParams.set("limit", "50");
    url.searchParams.set("filter", "deliveryCountry:US");
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" },
    });
    if (r.ok) {
      const j = await r.json();
      items = (j.itemSummaries || [])
        .map((it) => ({
          price: Number(it.price?.value),
          url: it.itemWebUrl || "",
          title: it.title || "",
        }))
        .filter((x) => Number.isFinite(x.price) && x.price > 0);
    }
  }

  // Fallback: broader query when primary returns too few results
  if (items.length < 3 && fallbackQuery) {
    const url = new URL("https://api.ebay.com/buy/browse/v1/item_summary/search");
    url.searchParams.set("q", fallbackQuery);
    url.searchParams.set("limit", "50");
    url.searchParams.set("filter", "deliveryCountry:US");
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" },
    });
    if (r.ok) {
      const j = await r.json();
      const fallbackItems = (j.itemSummaries || [])
        .map((it) => ({
          price: Number(it.price?.value),
          url: it.itemWebUrl || "",
          title: it.title || "",
        }))
        .filter((x) => Number.isFinite(x.price) && x.price > 0);
      if (fallbackItems.length > items.length) {
        items = fallbackItems;
        usedFallback = true;
      }
    }
  }

  if (items.length < 3) return { count: items.length, too_few: true, used_fallback: usedFallback };
  const prices = items.map((x) => x.price);
  const p25 = quantile(prices, 0.25), p75 = quantile(prices, 0.75), med = median(prices);
  // trim extreme outliers outside 3xIQR to reduce junk-listing noise, keep honest raw too
  const iqr = p75 - p25;
  const filtered = prices.filter((p) => p >= Math.max(0, p25 - iqr) && p <= p75 + iqr * 3);
  const fPrices = filtered.length >= 3 ? filtered : prices;
  return {
    count: fPrices.length,
    median: median(fPrices),
    iqr_low: quantile(fPrices, 0.25),
    iqr_high: quantile(fPrices, 0.75),
    source_urls: items.slice(0, 5).map((x) => x.url).filter(Boolean),
    raw_count: items.length,
    used_fallback,
  };
}

// ---------- value escalation: detect precious/high-value, recommend appraisal ----------

const HIGH_VALUE_HINTS =
  /gold|silver|platinum|diamond|jewel|karat|carat|hallmark|sterling|antique|rare|signed|provenance|art|first edition|collectible coin|medal|fine wine/i;

function needsAppraisal(item) {
  const text = `${item.category || ""} ${item.attribution_guess || ""} ${(item.material || []).join(" ")} ${item.condition_note || ""}`;
  return HIGH_VALUE_HINTS.test(text) || clampConfidence(item.confidence) < 0.35;
}

// ---------- main ----------

import { LIMITS, sha256Hex, userFor, planFor, reserve, commit, release, identified, allowance } from "./quota.js";

import { verifyPlay, purchaseSession, PlayError } from "./play.js";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/healthz" || url.pathname === "/") {
      return ok({ service: "crtc-analyzer", model: env.ANALYZER_MODEL || MODEL, ebay_comps: !!(env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET), auth_mode: env.AUTH_MODE === "transition" ? "transition" : "required", database: !!env.DB });
    }

    if (url.pathname === "/register" && req.method === "POST") {
      const id = crypto.randomUUID();
      return ok({ device_token: id });
    }

    // A customer presents a Play purchase, with or without an account; Google decides what it is worth.
    if (url.pathname === "/entitlements/play" && req.method === "POST") {
      if (!env.DB) return bad(503, "accounts are unavailable");
      const now = Date.now();
      try {
        const auth = req.headers.get("authorization");
        const user = auth ? await userFor(env.DB, auth, now) : null;
        if (auth && !user) return bad(401, "signed_out");
        if (!rateLimit(env, "verify:" + (user || req.headers.get("cf-connecting-ip") || "unknown"), 30)) return bad(429, "too many purchase checks today");
        const { sku, token } = await req.json().catch(() => ({}));
        const { userId, ...bought } = await verifyPlay(env, user, sku, token, now);
        const session = user ? undefined : await purchaseSession(env.DB, userId, bought.expiresAt, now);
        return ok({ ...bought, session, allowance: await allowance(env.DB, userId, now) });
      } catch (e) {
        return e instanceof PlayError ? bad(e.status, e.message) : bad(503, "purchase check failed; try again");
      }
    }

    if (url.pathname !== "/analyze" || req.method !== "POST") return bad(404, "not found");

    let body;
    try { body = await req.json(); } catch { return bad(400, "JSON body required"); }
    const image_b64 = body.image_b64 || body.image || body.photo;
    if (typeof image_b64 !== "string" || !image_b64) return bad(400, "image_b64 required");
    if (image_b64.length > MAX_IMAGE_BYTES * 1.4) return bad(413, "image too large; downscale to <=4MB");

    let bytes;
    try {
      const bin = atob(image_b64.replace(/^data:[^,]+,/, ""));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch {
      return bad(400, "invalid base64 image");
    }
    if (bytes.length > MAX_IMAGE_BYTES) return bad(413, "image too large");
    if (bytes.length < 256) return bad(400, "image too small");

    // AI requests fail closed: unless AUTH_MODE is explicitly "transition", a signed-in user and a working
    // database are required. "transition" keeps installed apps (no sign-in yet) working under a per-address cap.
    // The address comes from Cloudflare, never from the caller.
    const now = Date.now();
    const transition = env.AUTH_MODE === "transition";
    const auth = req.headers.get("authorization");
    if (!auth && !transition) return bad(401, "sign in to use the photo analyzer");
    let user = null, key = null, held = false;
    if (auth) {
      if (!env.DB) return bad(503, "accounts are unavailable; no check was used");
      try { user = await userFor(env.DB, auth, now); } catch { return bad(503, "accounts are unavailable; no check was used"); }
      if (!user) return bad(401, "signed_out");
    }
    const who = user ? "user:" + user : req.headers.get("cf-connecting-ip") || "anon";
    if (!rateLimit(env, who, user ? 100 : undefined)) return bad(429, "daily scan limit reached");

    if (user) {
      try {
        key = await sha256Hex(bytes);
        const state = await reserve(env.DB, user, key, LIMITS[await planFor(env.DB, user, now)], now);
        if (state === "full") return bad(402, "monthly AI photo checks used up");
        if (state === "busy") return bad(409, "this photo is already being analyzed");
        held = state === "held";
      } catch { return bad(503, "accounts are unavailable; no check was used"); }
    }

    let raw;
    try {
      raw = await env.AI.run(env.ANALYZER_MODEL || MODEL, {
        image: [...bytes],
        prompt: SYSTEM,
        max_tokens: 700,
      });
    } catch (e) {
      if (held) await release(env.DB, user, key, now);
      return bad(502, `model error: ${String(e).slice(0, 200)}`);
    }

    const model_text = raw?.response ?? raw?.choices?.[0]?.message?.content ?? raw?.description ?? raw?.result ?? "";
    const parsed = extractJson(typeof model_text === "string" ? model_text : JSON.stringify(model_text)) || {};
    const item = {
      category: String(parsed.category || "").slice(0, 120),
      attribution_guess: String(parsed.attribution_guess || "").slice(0, 120),
      material: Array.isArray(parsed.material) ? parsed.material.map((m) => String(m).slice(0, 40)).slice(0, 8) : [],
      condition: String(parsed.condition || "unknown").slice(0, 30),
      condition_note: String(parsed.condition_note || "").slice(0, 300),
      confidence: clampConfidence(parsed.confidence),
      next_shots: Array.isArray(parsed.next_shots) ? parsed.next_shots.map((n) => String(n).slice(0, 120)).slice(0, 3) : [],
      notes: String(parsed.notes || "").slice(0, 300),
    };
    // The server alone decides whether anything was identified: the model's own flag, then its wording.
    const found = String(parsed.identified).toLowerCase() !== "false" && identified(item.category);
    // safety net: nothing price-like survives
    const safeItem = stripPrices(item);

    const appraisal = needsAppraisal(item);

    // Build primary query (specific) and fallback query (broad category only)
    const primaryParts = [item.attribution_guess, item.category].filter(Boolean);
    const primaryQuery = primaryParts.join(" ").replace(/uncertain:\s*/i, "").slice(0, 100);

    // Fallback: use category + material for broader search
    const fallbackParts = [item.category];
    if (item.material && item.material.length > 0) {
      fallbackParts.push(item.material[0]);
    }
    const fallbackQuery = fallbackParts.join(" ").slice(0, 100);

    let comps = null;
    if (item.category && item.category !== "not_an_item") {
      try { comps = await ebayComps(env, primaryQuery, fallbackQuery); } catch { comps = null; }
    }

    // Sanity check: if primary query returned 0 results, flag low confidence
    let confidence = clampConfidence(item.confidence);
    if (comps && comps.raw_count === 0 && comps.used_fallback === false) {
      // Model identified something eBay knows nothing about — reduce confidence
      confidence = Math.min(confidence, 0.25);
    }

    // Deterministic range: middle 50% of currently-listed asking prices, labelled asking not sold.
    let result;
    if (comps && comps.median && comps.iqr_low != null && comps.iqr_high != null && !comps.too_few) {
      // range-only; use IQR bounds widened slightly; never a single point
      let low = Math.max(0, Math.min(comps.iqr_low, comps.median * 0.7));
      let high = Math.max(comps.iqr_high, comps.median * 1.3);
      result = {
        kind: "asking_price_range",
        low: Math.round(low * 100) / 100,
        high: Math.round(high * 100) / 100,
        comps: {
          count: comps.count,
          median: comps.median,
          iqr_low: comps.iqr_low,
          iqr_high: comps.iqr_high,
          source_urls: comps.source_urls || [],
          used_fallback: comps.used_fallback,
        },
        confidence: Math.round(confidence * 100) / 100,
        professional_appraisal_recommended: appraisal,
        label: LABEL,
      };
    } else {
      // Always include comps metadata so callers can see what was attempted
      const compsMeta = comps
        ? {
            attempted: true,
            primary_query: primaryQuery,
            fallback_query: fallbackQuery,
            primary_results: comps.raw_count || 0,
            fallback_results: comps.used_fallback ? (comps.count || 0) : 0,
            used_fallback: comps.used_fallback,
            too_few: comps.too_few,
          }
        : { attempted: false, reason: "eBay credentials not configured" };
      result = {
        kind: "identification_only",
        reason: !(env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET)
          ? "comps not connected"
          : comps?.too_few
            ? "not enough comparable listings"
            : confidence < 0.35
              ? "identification not confident enough for pricing"
              : "no usable comps found",
        comps: compsMeta,
        confidence: Math.round(confidence * 100) / 100,
        professional_appraisal_recommended: appraisal,
        label: LABEL,
      };
    }

    // Only an answer that names an item uses up the check.
    if (held) {
      if (found) await commit(env.DB, user, key, now);
      else await release(env.DB, user, key, now);
    }
    const out = { identified: found, item: safeItem, result };
    if (user) {
      try { out.allowance = await allowance(env.DB, user, now); } catch { /* the answer still stands */ }
    }
    return ok(out);
  },
};
