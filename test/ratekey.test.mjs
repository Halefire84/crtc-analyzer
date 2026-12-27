import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

test("a made-up device id does not reset the daily limit", async () => {
  const image_b64 = Buffer.alloc(4000, 7).toString("base64");
  const env = { AI: { run: async () => ({ response: '{"seen":"a watch","category":"watch"}' }) }, ANALYZER_DAILY_LIMIT: "3" };
  const codes = [];
  for (let i = 0; i < 5; i++) {
    const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", "x-device-id": `h${i}` };
    codes.push((await worker.fetch(new Request("https://x/analyze", { method: "POST", headers, body: JSON.stringify({ image_b64, device_id: `d${i}` }) }), env)).status);
  }
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

test("the standard daily limit is 50 for one address", async () => {
  const image_b64 = Buffer.alloc(4000, 7).toString("base64");
  const env = { AI: { run: async () => ({ response: '{"seen":"a watch","category":"watch"}' }) } };
  const codes = [];
  for (let i = 0; i < 51; i++) {
    const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" };
    codes.push((await worker.fetch(new Request("https://x/analyze", { method: "POST", headers, body: JSON.stringify({ image_b64 }) }), env)).status);
  }
  assert.ok(codes.slice(0, 50).every((c) => c === 200), codes.join(" "));
  assert.equal(codes[50], 429);
});
