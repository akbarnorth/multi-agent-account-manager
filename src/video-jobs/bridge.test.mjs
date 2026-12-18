import assert from "node:assert";
import { mergeLocalIntoQueue, parseQueue, pendingDispatch, textToB64 } from "./bridge.ts";
const job = (id, status, extra = {}) => ({ v: 1, kind: "video_job", id, niche: "gelang",
  product: id, still: "", prompt: "p", rules: [], status, assignee: null, attempts: [],
  resultFile: null, telegramMessageId: null, createdAtMs: 1, updatedAtMs: 1,
  dispatchedAtMs: null, ...extra });
const q = parseQueue(JSON.stringify({ v: 1, jobs: [job("a", "queued"), job("b", "queued", { dispatchedAtMs: 5 }), job("c", "done")] }));
assert.deepEqual(pendingDispatch(q, new Set()).map((j) => j.id), ["a"]);
// job lokal basi (claim manual lama) tidak memblokir dispatch ulang
assert.deepEqual(pendingDispatch(q, new Map([["a", "queued"]])).map((j) => j.id), ["a"]);
assert.deepEqual(pendingDispatch(q, new Map([["a", "done"]])), []);
const merged = mergeLocalIntoQueue(q, [job("a", "done", { resultFile: "https://x/v.mp4" })]);
assert.equal(merged.changed, true);
assert.equal(merged.queue.jobs[0].status, "done");
// resultFile results/ dari upload aplikasi tidak ditimpa URL grup
const q2 = { v: 1, jobs: [job("a", "done", { resultFile: "results/a.mp4" })] };
const m2 = mergeLocalIntoQueue(q2, [job("a", "done", { resultFile: "https://x/v.mp4" })]);
assert.equal(m2.queue.jobs[0].resultFile, "results/a.mp4");
// delivered tidak disentuh
const q3 = { v: 1, jobs: [job("a", "delivered", { telegramMessageId: 9 })] };
assert.equal(mergeLocalIntoQueue(q3, [job("a", "queued")]).queue.jobs[0].status, "delivered");
assert.equal(Buffer.from(textToB64("halo ✓"), "base64").toString(), "halo ✓");
assert.throws(() => parseQueue('{"v":2,"jobs":[]}'));
console.log("bridge.test OK");
