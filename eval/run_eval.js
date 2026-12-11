// Runtime checks against a live worker + pure-logic checks.
// Run: node eval/run_eval.js https://crtc-analyzer.haleclh.workers.dev
import { readFileSync } from "node:fs";

const BASE = process.argv[2] || "https://crtc-analyzer.haleclh.workers.dev";
let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, detail); }
}

const BANNED_KEY = /price|value|worth|cost|dollar|usd|amount|estimate|fee|sold/i;
function findBanned(obj, path = "") {
  if (obj == null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) { const hit = findBanned(obj[i], `${path}[${i}]`); if (hit) return hit; }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (BANNED_KEY.test(k)) return `${path}.${k}`;
    const hit = findBanned(v, `${path}.${k}`); if (hit) return hit;
  }
  return null;
}

async function post(body, headers = {}) {
  const r = await fetch(BASE + "/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch { /* */ }
  return { status: r.status, json: j };
}

// --- health ---
{
  const r = await fetch(BASE + "/healthz");
  const j = await r.json();
  check("healthz ok", r.ok && j.ok && j.service === "crtc-analyzer", JSON.stringify(j));
  console.log("   model:", j.model, "ebay_comps:", j.ebay_comps);
}

// --- validation ---
check("malformed json -> 400", (await post("{not json")).status === 400);
check("missing image -> 400", (await post({})).status === 400);
{ const s = (await post({ image_b64: "!!!notbase64!!!" })).status; check("invalid base64 -> 400/413", s === 400 || s === 413, `status=${s}`); }

// --- pure logic checks (mirrors worker) ---
{
  const stripPrices = (obj) => {
    if (obj == null || typeof obj !== "object") return obj;
    const BANNED = /price|value|worth|cost|dollar|usd|amount|estimate|fee|sold/i;
    if (Array.isArray(obj)) return obj.map(stripPrices);
    const out = {};
    for (const [k, v] of Object.entries(obj)) { if (!BANNED.test(k)) out[k] = stripPrices(v); }
    return out;
  };
  const poisoned = { category: "toaster", price: 40, value_estimate: "$30", material: [{ metal: true }], sold: 99, condition: "good" };
  const clean = stripPrices(poisoned);
  check("stripPrices removes poisoned keys", !findBanned(clean), JSON.stringify(clean));
  check("stripPrices keeps safe keys", clean.category === "toaster" && clean.condition === "good");
}

// --- real image ---
{
  const png = readFileSync(process.argv[3] || "test-image.png");
  const img_b64 = png.toString("base64");
  const { status, json } = await post({ image_b64: img_b64, device_id: "eval" });
  check("real image -> 200", status === 200, `status=${status} ${JSON.stringify(json).slice(0, 200)}`);
  if (json?.ok) {
    const item = json.item || {};
    for (const k of ["category","attribution_guess","material","condition","condition_note","confidence","next_shots","notes"])
      check(`item has ${k}`, k in item);
    check("confidence in [0,1]", typeof item.confidence === "number" && item.confidence >= 0 && item.confidence <= 1);
    check("material is array", Array.isArray(item.material));
    const hit = findBanned(json);
    check("NO price-like keys anywhere in payload", hit == null, hit || "");
    const r = json.result || {};
    check("result kind valid", r.kind === "identification_only" || r.kind === "asking_price_range");
    check("label honest", typeof r.label === "string" && /not an appraisal/i.test(r.label) && !/\bguaranteed\b/i.test(r.label));
    if (r.kind === "asking_price_range") {
      check("range low<high, low>=0", r.low >= 0 && r.high > r.low, `${r.low}-${r.high}`);
      check("no point value", !("price" in r));
      check("comps count", Number(r.comps?.count) > 0);
      check("comps sources", Array.isArray(r.comps?.source_urls));
      check("honestly labeled asking not sold", /not a sold-price check/i.test(r.label));
    }
    check("professional_appraisal_recommended boolean", typeof r.professional_appraisal_recommended === "boolean");
  }
}

// --- oversized ---
{
  const big = Buffer.alloc(5 * 1024 * 1024, 1).toString("base64");
  const { status } = await post({ image_b64: big });
  check("oversized -> 413", status === 413, `status=${status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
