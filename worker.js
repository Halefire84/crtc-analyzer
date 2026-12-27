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

// No example item here: the model copied the old one ("mid-century teak sideboard") for blank photos.
const SYSTEM = `You are an identification engine for resellers. Look at the photo and return ONE JSON
object. You are NOT allowed to output any price, value, worth, cost, dollar amount, or estimate.
Describe only what is visible in this photo. Never fill in details you cannot see. Fields, in this order:
{
  "seen": "what the photo shows, in a few words; write nothing if it is blank, one flat color, too dark or too blurry",
  "category": "short noun phrase naming the main item in 'seen', or not_an_item",
  "attribution_guess": "maker/brand/pattern guess or empty string; prefix with 'uncertain:' if unsure",
  "material": ["materials you can see; empty list if unsure"],
  "condition": "one of: excellent|good|fair|poor|unknown",
  "condition_note": "only wear, damage, labels or stamps you can see; otherwise empty string",
  "confidence": "number 0..1, how sure the identification is",
  "next_shots": ["up to 3 specific photos that would improve identification"],
  "notes": "one sentence, no prices, no valuation"
}
If there is nothing to identify, or the photo is not of an item someone could resell, set category="not_an_item". A person is not an item.
Return JSON only. No prose. No price. No markdown.`;

// ---------- nothing to identify ----------

/** True when the model says it saw nothing. The app then shows "not identified" and takes no check from the customer. */
export function sawNothing(parsed) {
  const seen = String(parsed.seen ?? "").trim().toLowerCase();
  return parsed.seen !== undefined && /^(|nothing( .*)?|none|n\/?a|blank|empty|(a |an )?(blank|empty|plain|solid|flat|uniform|gray|grey|black|white|dark|blurry|blurred)( (gray|grey|black|white|colored|dark))? (photo|image|background|color|colour|screen|surface|square|rectangle))\.?$/.test(seen);
}

/**
 * True for a JPEG with almost no detail: one flat color, a covered lens, a black frame. The app always sends JPEG at
 * quality 85. Flat pictures measure 0.007 to 0.016 bytes per pixel, a small item on plain white 0.026. Anything unclear goes to the model.
 */
export function flatPicture(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return false;
  for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + (b[i + 2] << 8) + b[i + 3]) {
    if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) {
      const pixels = ((b[i + 5] << 8) + b[i + 6]) * ((b[i + 7] << 8) + b[i + 8]);
      return pixels >= 40000 && b.length / pixels < 0.018;
    }
  }
  return false;
}

const NOTHING = { category: "not_an_item", attribution_guess: "", material: [], condition: "unknown", condition_note: "", confidence: 0, next_shots: ["the whole item in good light"], notes: "No item could be seen in this photo." };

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

// give the check back when the model fails, so "No check was used" is true
function refund(key) {
  const b = buckets.get(key);
  if (b && b.count > 0) b.count -= 1;
}

const MODEL_WAIT_MS = 45000;
function withTimeout(work, ms) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("model timeout")), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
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

async function ebayComps(env, query) {
  const token = await ebayToken(env);
  if (!token || !query) return null;
  const url = new URL("https://api.ebay.com/buy/browse/v1/item_summary/search");
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "50");
  url.searchParams.set("filter", "deliveryCountry:US");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" } });
  if (!r.ok) return null;
  const j = await r.json();
  const items = (j.itemSummaries || [])
    .map((it) => ({
      price: Number(it.price?.value),
      url: it.itemWebUrl || "",
      title: it.title || "",
    }))
    .filter((x) => Number.isFinite(x.price) && x.price > 0);
  if (items.length < 3) return { count: items.length, too_few: true };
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
  };
}

// ---------- value escalation: detect precious/high-value, recommend appraisal ----------

const HIGH_VALUE_HINTS =
  /gold|silver|platinum|diamond|jewel|karat|carat|hallmark|sterling|antique|rare|signed|provenance|art|first edition|collectible coin|medal|fine wine/i;

function needsAppraisal(item) {
  const text = `${item.category || ""} ${item.attribution_guess || ""} ${(item.material || []).join(" ")} ${item.condition_note || ""}`;
  return HIGH_VALUE_HINTS.test(text) || clampConfidence(item.confidence) < 0.35;
}

// ---------- a person reports a wrong or offensive answer (Google Play AI-generated content policy) ----------

const REPORT_REASONS = ["wrong", "offensive", "other"];
const REPORT_DAYS = 180, REPORTS_PER_DAY = 10;
const reportCounts = new Map();

/** Keeps what the AI said and why it was reported. Never the photo, the IP address or anything about the person. */
async function saveReport(req, env) {
  if (!env.REPORTS) return bad(503, "Reports cannot be saved right now.");
  const text = await req.text();
  if (text.length > 4000) return bad(413, "report too large");
  let b;
  try { b = JSON.parse(text); } catch { return bad(400, "JSON body required"); }
  if (!b || !REPORT_REASONS.includes(b.reason)) return bad(400, "reason must be wrong, offensive or other");
  const day = new Date().toISOString().slice(0, 10), key = `${day}|${req.headers.get("cf-connecting-ip") || "anon"}`;
  for (const k of reportCounts.keys()) if (!k.startsWith(day)) reportCounts.delete(k);   // only in memory, only for today
  const n = (reportCounts.get(key) || 0) + 1;
  if (n > REPORTS_PER_DAY) return bad(429, "Too many reports today. Please try again tomorrow.");
  const cut = (v) => String(v ?? "").slice(0, 200);
  const report = { at: new Date().toISOString(), reason: b.reason, category: cut(b.category), guess: cut(b.guess), notes: cut(b.notes), app: cut(b.app).slice(0, 20) };
  try {
    await env.REPORTS.put(`${b.reason}:${report.at}:${crypto.randomUUID()}`, JSON.stringify(report), { expirationTtl: REPORT_DAYS * 86400 });
  } catch (e) { console.error(e); return bad(503, "Reports cannot be saved right now."); }
  reportCounts.set(key, n);
  return ok({ saved: true });
}

// ---------- main ----------

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/healthz" || url.pathname === "/") {
      return ok({ service: "crtc-analyzer", model: env.ANALYZER_MODEL || MODEL, ebay_comps: !!(env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET) });
    }

    if (url.pathname === "/register" && req.method === "POST") {
      const id = crypto.randomUUID();
      return ok({ device_token: id });
    }

    if (url.pathname === "/report" && req.method === "POST") return saveReport(req, env);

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

    const device = req.headers.get("cf-connecting-ip") || "anon"; // rate key = connecting IP only; body/header ids are client-controlled and must not reset the limit
    if (!rateLimit(env, String(device))) return bad(429, "You have used today's photo checks. They come back tomorrow. You can still type in an item yourself.");

    let raw;
    const flat = flatPicture(bytes);
    if (!flat) try {
      raw = await withTimeout(env.AI.run(env.ANALYZER_MODEL || MODEL, {
        image: [...bytes],
        prompt: SYSTEM,
        max_tokens: 700,
      }), Number(env.ANALYZER_WAIT_MS || MODEL_WAIT_MS));
    } catch (e) {
      console.error(e);
      refund(String(device));
      if (e?.message === "model timeout") return bad(504, "The photo check took too long. No check was used. Please try again.");
      return bad(502, "The photo check is not available right now. No check was used. Please try again later.");
    }

    const model_text = raw?.response ?? raw?.choices?.[0]?.message?.content ?? raw?.description ?? raw?.result ?? "";
    const parsed = extractJson(typeof model_text === "string" ? model_text : JSON.stringify(model_text)) || {};
    const item = flat || sawNothing(parsed) ? { ...NOTHING } : {
      category: String(parsed.category || "").slice(0, 120),
      attribution_guess: String(parsed.attribution_guess || "").slice(0, 120),
      material: Array.isArray(parsed.material) ? parsed.material.map((m) => String(m).slice(0, 40)).slice(0, 8) : [],
      condition: String(parsed.condition || "unknown").slice(0, 30),
      condition_note: String(parsed.condition_note || "").slice(0, 300),
      confidence: clampConfidence(parsed.confidence),
      next_shots: Array.isArray(parsed.next_shots) ? parsed.next_shots.map((n) => String(n).slice(0, 120)).slice(0, 3) : [],
      notes: String(parsed.notes || "").slice(0, 300),
    };
    // expose empty category to the app when nothing was identified; internal checks still compare with "not_an_item"
    if (item.category === "not_an_item") item.category = "";
    // safety net: nothing price-like survives
    const safeItem = stripPrices(item);

    const appraisal = needsAppraisal(item);
    const query = [item.attribution_guess, item.category].filter(Boolean).join(" ").replace(/uncertain:\s*/i, "").slice(0, 100);

    let comps = null;
    if (item.category && item.category !== "not_an_item" && clampConfidence(item.confidence) >= 0.35) {
      try { comps = await ebayComps(env, query); } catch { comps = null; }
    }

    // deterministic range: middle 50% of currently-listed asking prices, labelled asking not sold.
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
        },
        confidence: Math.round(clampConfidence(item.confidence) * 100) / 100,
        professional_appraisal_recommended: appraisal,
        label: LABEL,
      };
    } else {
      result = {
        kind: "identification_only",
        reason: !(env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET)
          ? "comps not connected"
          : comps?.too_few
            ? "not enough comparable listings"
            : clampConfidence(item.confidence) < 0.35
              ? "identification not confident enough for pricing"
              : "no usable comps found",
        confidence: Math.round(clampConfidence(item.confidence) * 100) / 100,
        professional_appraisal_recommended: appraisal,
        label: LABEL,
      };
    }

    return ok({ item: safeItem, result });
  },
};
