// Tes cepat protokol + failover. Jalankan: node --experimental-strip-types src/video-jobs/protocol.test.mjs
import assert from "node:assert";
import { makeJob, encodeJobMessage, decodeJobMessage, applyReply } from "./protocol.ts";
import { pickWorker } from "./select.ts";

const job = makeJob({
  id: "20261218-fishing-teleskopik_hijau",
  niche: "fishing",
  product: "Joran Teleskopik Hijau",
  still: "stills-fishing/fishing_teleskopik_hijau.jpg",
  prompt: "case miring pelan, tanpa zoom",
  rules: ["9:16", "10-15s", "no-voice", "no-zoom"],
  nowMs: 1,
});
assert.deepEqual(decodeJobMessage(encodeJobMessage(job)), job);

const workers = [
  { uuid: "a", alias: "Muse A", quotaUsedPercent: 100, authOk: true },
  { uuid: "b", alias: "Muse B", quotaUsedPercent: 80, authOk: true },
  { uuid: "c", alias: "Muse C", quotaUsedPercent: 20, authOk: true },
];
assert.equal(pickWorker(job, workers).uuid, "c"); // sisa kuota terbesar

let j = applyReply(job, { v: 1, kind: "claim", id: job.id, by: "c" }, 2);
assert.equal(j.status, "claimed");
j = applyReply(j, { v: 1, kind: "limit", id: job.id, by: "c" }, 3);
assert.equal(j.status, "queued"); // failover: antre lagi
assert.equal(pickWorker(j, workers).uuid, "b"); // c dilewati, a penuh
j = applyReply(j, { v: 1, kind: "done", id: job.id, by: "b", file: "out.mp4" }, 4);
assert.equal(j.status, "done");
assert.equal(j.resultFile, "out.mp4");

console.log("OK: protokol + failover lolos");
