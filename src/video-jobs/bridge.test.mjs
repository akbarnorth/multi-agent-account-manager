import assert from "node:assert";
import { GitHubQueueClient, markQueueDispatched, mergeLocalIntoQueue, parseQueue, pendingDispatch, textToB64 } from "./bridge.ts";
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
// fetch global tanpa bind: di webview, this.fetchFn(...) melempar
// "Illegal invocation" bila this bukan Window. Client harus memanggilnya
// dengan this = globalThis.
function windowFetch() {
  if (this !== globalThis) throw new TypeError("Illegal invocation");
  return Promise.resolve({ status: 404, ok: false });
}
const client = new GitHubQueueClient(
  { token: "t", repo: "o/r", groupId: "g" }, windowFetch);
assert.equal(await client.getFile("queue/jobs.json"), null);
// duplikat dispatch: assignee terisi walau dispatchedAtMs null (writeback
// lama gagal) -> tidak didispatch ulang; begitu juga id tercatat lokal.
const qDup = { v: 1, jobs: [job("tes-001", "queued", { assignee: "w1" }),
  job("x", "queued"), job("y", "queued")] };
assert.deepEqual(pendingDispatch(qDup, new Map(), new Set(["x"])).map((j) => j.id), ["y"]);
assert.deepEqual(pendingDispatch(qDup, new Map([["y", "claimed"]])).map((j) => j.id), ["x"]);
// markQueueDispatched: status claimed + dispatchedAtMs + assignee
const qMarked = markQueueDispatched(qDup, "y", "w2", "https://s/y.jpg", 12345);
const y = qMarked.jobs.find((j) => j.id === "y");
assert.equal(y.status, "claimed");
assert.equal(y.dispatchedAtMs, 12345);
assert.equal(y.assignee, "w2");
assert.deepEqual(pendingDispatch(qMarked, new Map()).map((j) => j.id), ["x"]); // y claimed, tes-001 ada assignee
// merge tidak menghapus dispatchedAtMs; assignee tanpa dispatchedAtMs di-backfill
const mDup = mergeLocalIntoQueue(qDup, [job("tes-001", "claimed", { assignee: "w1", updatedAtMs: 99 })]);
assert.equal(mDup.queue.jobs[0].dispatchedAtMs, 99);
const mKeep = mergeLocalIntoQueue(qMarked, [job("y", "claimed", { assignee: "w2", updatedAtMs: 20000 })]);
assert.equal(mKeep.queue.jobs.find((j) => j.id === "y").dispatchedAtMs, 12345);
// limit/failover: lokal queued tanpa assignee -> dispatchedAtMs dibersihkan
const mLimit = mergeLocalIntoQueue(qMarked,
  [job("y", "queued", { assignee: null, attempts: ["w2"], updatedAtMs: 30000 })]);
const yLimit = mLimit.queue.jobs.find((j) => j.id === "y");
assert.equal(yLimit.status, "queued");
assert.equal(yLimit.dispatchedAtMs, null);
assert.deepEqual(pendingDispatch(mLimit.queue, new Map()).map((j) => j.id), ["x", "y"]);
console.log("bridge.test OK");
