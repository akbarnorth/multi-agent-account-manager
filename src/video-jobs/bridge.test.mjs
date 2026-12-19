import assert from "node:assert";
import { applyQueueResets, loadBridgeConfig, saveBridgeConfig, CLAIM_TIMEOUT_MS, GitHubPutConflictError, GitHubQueueClient, isQueueReset, markQueueDispatched, mergeLocalIntoQueue, parseQueue, pendingDispatch, requeueTimedOutJobs, textToB64 } from "./bridge.ts";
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
// reset antrean koordinator: queue queued + assignee/dispatchedAtMs null +
// updatedAtMs lebih baru dari lokal claimed -> lokal direset, boleh dispatch
// ulang setelah catatan dispatched di-unmark, merge tidak menulis balik claimed.
const qReset = { v: 1, jobs: [job("r", "queued", { updatedAtMs: 5000 }),
  job("s", "queued", { updatedAtMs: 5000 })] };
const localClaimed = [job("r", "claimed", { assignee: "w1", attempts: ["w1"], updatedAtMs: 1000 })];
assert.equal(isQueueReset(qReset.jobs[0], localClaimed[0]), true);
const reset = applyQueueResets(qReset, localClaimed, new Set(["r"]));
assert.deepEqual(reset.resetIds, ["r"]); // s job baru biasa, bukan reset
assert.equal(reset.jobs[0].status, "queued");
assert.equal(reset.jobs[0].assignee, null);
assert.deepEqual(reset.jobs[0].attempts, []);
assert.equal(reset.jobs[0].updatedAtMs, 5000);
// sebelum unmark: masih terblokir catatan dispatched; sesudah unmark: jalan
assert.deepEqual(pendingDispatch(qReset, new Map([["r", "queued"]]), new Set(["r"]))
  .map((j) => j.id), ["s"]);
assert.deepEqual(pendingDispatch(qReset, new Map([["r", "queued"]]), new Set())
  .map((j) => j.id), ["r", "s"]);
// merge dengan lokal basi (belum direset) tidak menimpa reset jadi claimed
const mReset = mergeLocalIntoQueue(qReset, localClaimed);
assert.equal(mReset.queue.jobs[0].status, "queued");
assert.equal(mReset.queue.jobs[0].assignee, null);
assert.equal(mReset.queue.jobs[0].dispatchedAtMs, null);
assert.equal(mReset.changed, false);
// bukan reset: queue tidak lebih baru dari lokal (mis. failover limit biasa)
const qOld = { v: 1, jobs: [job("r", "queued", { updatedAtMs: 1000 })] };
assert.equal(isQueueReset(qOld.jobs[0], localClaimed[0]), false);
assert.deepEqual(applyQueueResets(qOld, localClaimed, new Set(["r"])).resetIds, []);
// bukan reset: queue masih ada assignee/dispatchedAtMs walau lebih baru
const qAssigned = { v: 1, jobs: [job("r", "queued", { assignee: "w1", updatedAtMs: 9000 })] };
assert.equal(isQueueReset(qAssigned.jobs[0], localClaimed[0]), false);
const qDispatched = { v: 1, jobs: [job("r", "queued", { dispatchedAtMs: 8000, updatedAtMs: 9000 })] };
assert.equal(isQueueReset(qDispatched.jobs[0], localClaimed[0]), false);
// catatan dispatched basi tanpa job lokal ikut dibersihkan (unmark)
assert.deepEqual(applyQueueResets(qReset, [], new Set(["s"])).resetIds, ["s"]);
// PUT 409 (sha berubah: koordinator push di antara GET dan PUT) ->
// refetch segar, resolver re-merge status lokal ke isi segar, retry sha segar.
{
  const freshText = JSON.stringify({ v: 1, jobs: [job("a", "queued"), job("b", "queued")] });
  const puts = [];
  let putCount = 0;
  const fetch409 = (url, init = {}) => {
    if (init.method === "PUT") {
      putCount++;
      puts.push(JSON.parse(init.body));
      if (putCount === 1)
        return Promise.resolve({ status: 409, ok: false,
          text: () => Promise.resolve('{"message":"queue/jobs.json does not match abc"}') });
      return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve("{}") });
    }
    return Promise.resolve({ status: 200, ok: true,
      json: () => Promise.resolve({ content: Buffer.from(freshText).toString("base64"), sha: "sha-baru" }) });
  };
  const c = new GitHubQueueClient({ token: "t", repo: "o/r", groupId: "g" }, fetch409);
  const local = [job("a", "claimed", { assignee: "w1", attempts: ["w1"], updatedAtMs: 99 })];
  await c.putText("queue/jobs.json", JSON.stringify({ v: 1, jobs: [job("a", "claimed")] }),
    "bridge: dispatch a", "sha-lama",
    (fresh) => JSON.stringify(mergeLocalIntoQueue(parseQueue(fresh.text), local).queue, null, 1));
  assert.equal(putCount, 2);
  assert.equal(puts[0].sha, "sha-lama");
  assert.equal(puts[1].sha, "sha-baru");
  const written = parseQueue(Buffer.from(puts[1].content, "base64").toString());
  assert.deepEqual(written.jobs.map((j) => j.id), ["a", "b"]); // job baru koordinator tidak ketimpa
  assert.equal(written.jobs[0].status, "claimed");
  assert.equal(written.jobs[0].assignee, "w1");
}
// 409 terus-menerus: berhenti setelah 3 percobaan PUT, error tetap dilempar.
{
  let puts = 0, gets = 0;
  const fetchAlways409 = (url, init = {}) => {
    if (init.method === "PUT") {
      puts++;
      return Promise.resolve({ status: 409, ok: false, text: () => Promise.resolve("conflict") });
    }
    gets++;
    return Promise.resolve({ status: 200, ok: true,
      json: () => Promise.resolve({ content: Buffer.from("{}").toString("base64"), sha: `s${gets}` }) });
  };
  const c = new GitHubQueueClient({ token: "t", repo: "o/r", groupId: "g" }, fetchAlways409);
  await assert.rejects(
    c.putText("queue/jobs.json", "x", "m", "s0", () => "y"),
    (e) => e instanceof GitHubPutConflictError && e.status === 409);
  assert.equal(puts, 3);
  assert.equal(gets, 2);
}
// resolver null (isi segar sudah sesuai) -> tidak ada PUT kedua.
{
  let puts = 0;
  const fetch409Once = (url, init = {}) => {
    if (init.method === "PUT") {
      puts++;
      return Promise.resolve({ status: 409, ok: false, text: () => Promise.resolve("conflict") });
    }
    return Promise.resolve({ status: 200, ok: true,
      json: () => Promise.resolve({ content: Buffer.from("{}").toString("base64"), sha: "s1" }) });
  };
  const c = new GitHubQueueClient({ token: "t", repo: "o/r", groupId: "g" }, fetch409Once);
  await c.putText("queue/jobs.json", "x", "m", "s0", () => null);
  assert.equal(puts, 1);
}
// error non-409 tidak di-retry.
{
  let puts = 0;
  const fetch500 = () => { puts++;
    return Promise.resolve({ status: 500, ok: false, text: () => Promise.resolve("boom") }); };
  const c = new GitHubQueueClient({ token: "t", repo: "o/r", groupId: "g" }, fetch500);
  await assert.rejects(c.putText("queue/jobs.json", "x", "m", "s0", () => "y"), /HTTP 500/);
  assert.equal(puts, 1);
}
// putBinary kena 409 sekali -> refetch sha lalu retry berhasil.
{
  let puts = 0, gets = 0;
  const fetchBin = (url, init = {}) => {
    if (init.method === "PUT") {
      puts++;
      return Promise.resolve(puts === 1
        ? { status: 409, ok: false, text: () => Promise.resolve("conflict") }
        : { status: 200, ok: true, text: () => Promise.resolve("{}") });
    }
    gets++;
    return Promise.resolve({ status: 200, ok: true,
      json: () => Promise.resolve({ content: Buffer.from("lama").toString("base64"), sha: `s${gets}` }) });
  };
  const c = new GitHubQueueClient({ token: "t", repo: "o/r", groupId: "g" }, fetchBin);
  await c.putBinary("results/a.mp4", new Uint8Array([1, 2, 3]), "hasil a");
  assert.equal(puts, 2);
  assert.equal(gets, 2);
}
// batas waktu claimed: worker diam >15 menit -> antre lagi, attempts
// mencatat worker lama, boleh dispatch ke worker lain setelah unmark.
{
  const now = 10_000_000;
  const qStuck = { v: 1, jobs: [
    job("stuck", "claimed", { assignee: "w1", attempts: ["w1"],
      dispatchedAtMs: now - CLAIM_TIMEOUT_MS - 1, updatedAtMs: now - CLAIM_TIMEOUT_MS }),
    job("fresh", "claimed", { assignee: "w2", attempts: ["w2"],
      dispatchedAtMs: now - 60_000, updatedAtMs: now - 60_000 }),
    job("done-local", "claimed", { assignee: "w3", attempts: ["w3"],
      dispatchedAtMs: now - CLAIM_TIMEOUT_MS - 1 }),
    job("uploaded", "claimed", { assignee: "w4", attempts: ["w4"],
      dispatchedAtMs: now - CLAIM_TIMEOUT_MS - 1, resultFile: "results/uploaded.mp4" }),
  ] };
  const localStuck = [
    job("stuck", "claimed", { assignee: "w1", attempts: ["w1"] }),
    job("done-local", "done", { assignee: "w3", resultFile: "https://x/v.mp4" }),
  ];
  const timed = requeueTimedOutJobs(qStuck, localStuck, now);
  assert.deepEqual(timed.requeuedIds, ["stuck"]); // fresh/done/uploaded tidak disentuh
  const stuck = timed.queue.jobs.find((j) => j.id === "stuck");
  assert.equal(stuck.status, "queued");
  assert.equal(stuck.assignee, null);
  assert.equal(stuck.dispatchedAtMs, null);
  assert.deepEqual(stuck.attempts, ["w1"]); // rotasi melewati w1
  assert.equal(timed.jobs.find((j) => j.id === "stuck").status, "queued");
  assert.equal(timed.jobs.find((j) => j.id === "done-local").status, "done");
  // sesudah unmark, job nyangkut masuk pending dispatch lagi
  assert.deepEqual(pendingDispatch(timed.queue,
    new Map(timed.jobs.map((j) => [j.id, j.status])), new Set())
    .map((j) => j.id), ["stuck"]);
  // merge akhir tick tidak menulis balik claimed lama untuk job ter-requeue
  const mTimed = mergeLocalIntoQueue(timed.queue, timed.jobs);
  assert.equal(mTimed.queue.jobs.find((j) => j.id === "stuck").status, "queued");
  assert.equal(mTimed.queue.jobs.find((j) => j.id === "stuck").dispatchedAtMs, null);
  // belum lewat batas: tidak ada yang berubah
  assert.deepEqual(requeueTimedOutJobs(qStuck, localStuck,
    now - CLAIM_TIMEOUT_MS).requeuedIds, []);
}
// excludedWorkerIds persisten di config bridge: config lama tanpa field
// otomatis melarang koordinator; tambahan panel ikut tersimpan.
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  store.set("maam.videoBridge.v1", JSON.stringify(
    { token: "t", repo: "o/r", groupId: "g" }));
  assert.deepEqual(loadBridgeConfig().excludedWorkerIds,
    ["f57b7c2d-f74b-419d-ab05-f4b8fe8cf532"]);
  saveBridgeConfig({ token: "t", repo: "o/r", groupId: "g",
    excludedWorkerIds: ["tambahan"] });
  assert.deepEqual(loadBridgeConfig().excludedWorkerIds,
    ["f57b7c2d-f74b-419d-ab05-f4b8fe8cf532", "tambahan"]);
  delete globalThis.localStorage;
}
console.log("bridge.test OK");
