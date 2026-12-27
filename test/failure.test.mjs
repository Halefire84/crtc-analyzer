import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const good = { response: '{"seen":"a watch","category":"watch"}' };
const image_b64 = Buffer.alloc(4000, 7).toString("base64");
const send = (env, ip) => worker.fetch(new Request("https://x/analyze", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ image_b64 }) }), env);

test("a failed or slow photo check does not use up a check", async () => {
  let run = async () => { throw new Error("down"); };
  const env = { AI: { run: () => run() }, ANALYZER_DAILY_LIMIT: "1", ANALYZER_WAIT_MS: "20" };
  assert.equal((await send(env, "203.0.113.20")).status, 502);
  run = () => new Promise(() => {});
  const slow = await send(env, "203.0.113.20");
  assert.equal(slow.status, 504);
  assert.match(await slow.text(), /took too long. No check was used/);
  run = async () => good;
  assert.equal((await send(env, "203.0.113.20")).status, 200);
  const over = await send(env, "203.0.113.20");
  assert.equal(over.status, 429);
  assert.match(await over.text(), /come back tomorrow/);
});
