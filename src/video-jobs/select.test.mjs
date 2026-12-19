// Tes rotasi worker: job batch tidak boleh numpuk ke satu akun.
// Regresi: 18 job satu batch semua ke assignee yang sama karena
// pickWorker stateless dan kuota semua seri (tidak diketahui = 50).
import assert from "node:assert";
import { makeJob } from "./protocol.ts";
import {
  DEFAULT_EXCLUDED_WORKER_IDS,
  MAX_IN_FLIGHT_PER_WORKER,
  emptyRotation,
  inFlightCounts,
  parseExcludedWorkerIds,
  parseRotation,
  pickWorker,
  recordAssignment,
} from "./select.ts";

const cand = (uuid, quotaUsedPercent = null) => ({
  uuid, alias: uuid, quotaUsedPercent, authOk: true,
});
const job = (id) => makeJob({
  id, niche: "gelang", product: id, still: "s.jpg", prompt: "p", rules: ["9:16"],
});

// 1) Batch 18 job, 9 worker kuota tidak diketahui: menyebar rata,
//    maks 2 in-flight per worker (bukan 18 ke satu, bukan 10 ke satu).
{
  assert.equal(MAX_IN_FLIGHT_PER_WORKER, 2);
  const candidates = Array.from({ length: 9 }, (_, i) => cand(`w${i + 1}`));
  const rotation = emptyRotation();
  const jobs = [];
  const picked = [];
  for (let i = 0; i < 18; i++) {
    const j = job(`j${i}`);
    const worker = pickWorker(j, candidates, undefined, { jobs, rotation });
    assert.ok(worker);
    picked.push(worker.uuid);
    recordAssignment(rotation, worker.uuid, candidates.indexOf(worker));
    jobs.push({ ...j, status: "claimed", assignee: worker.uuid });
  }
  assert.deepEqual(picked.slice(0, 9),
    ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9"]); // giliran berpindah
  const counts = {};
  for (const uuid of picked) counts[uuid] = (counts[uuid] ?? 0) + 1;
  assert.deepEqual(Object.values(counts).sort(), [2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.equal(rotation.lastAssignedUuid, picked[17]);
  assert.equal(rotation.seq, 18);
  // Job ke-19 saat semua worker penuh (2 in-flight): null, tetap queued
  // untuk tick berikutnya — tidak dipaksakan numpuk ke worker mana pun.
  assert.equal(pickWorker(job("j18"), candidates, undefined, { jobs, rotation }), null);
  // Satu job done membebaskan slot worker-nya untuk job berikutnya.
  jobs[0] = { ...jobs[0], status: "done" };
  assert.equal(
    pickWorker(job("j18"), candidates, undefined, { jobs, rotation }).uuid, "w1");
}

// 2) In-flight tersedikit menang atas kuota terkecil.
{
  const candidates = [cand("longgar", 10), cand("sibuk-balik", 80)];
  const jobs = [
    { ...job("a"), status: "claimed", assignee: "longgar" },
    { ...job("b"), status: "claimed", assignee: "longgar" },
  ];
  const worker = pickWorker(job("c"), candidates, undefined, { jobs, rotation: emptyRotation() });
  assert.equal(worker.uuid, "sibuk-balik"); // longgar sudah pegang 2 job
}

// 3) In-flight seri -> kuota terkecil; kuota seri -> least-recently-assigned.
{
  const candidates = [cand("w1", 90), cand("w2", 20)];
  assert.equal(pickWorker(job("x"), candidates).uuid, "w2");
  const tied = [cand("w1"), cand("w2"), cand("w3")];
  const rotation = emptyRotation();
  recordAssignment(rotation, "w1", 0);
  recordAssignment(rotation, "w2", 1);
  // Semua in-flight 0 (job sebelumnya sudah done): giliran ke yang belum pernah.
  assert.equal(pickWorker(job("y"), tied, undefined, { jobs: [], rotation }).uuid, "w3");
  recordAssignment(rotation, "w3", 2);
  assert.equal(pickWorker(job("z"), tied, undefined, { jobs: [], rotation }).uuid, "w1");
}

// 4) inFlightCounts: dedupe id (queue+lokal), queued+assignee dihitung,
//    done/delivered tidak.
{
  const jobs = [
    { ...job("a"), status: "claimed", assignee: "w1" },
    { ...job("a"), status: "claimed", assignee: "w1" }, // duplikat id sama
    { ...job("b"), status: "queued", assignee: "w1" }, // format lama
    { ...job("c"), status: "done", assignee: "w1" },
    { ...job("d"), status: "claimed", assignee: "w2" },
    { ...job("e"), status: "queued", assignee: null },
  ];
  const counts = inFlightCounts(jobs);
  assert.equal(counts.get("w1"), 2);
  assert.equal(counts.get("w2"), 1);
}

// 5) Eligibilitas lama tetap: kuota 100%, sudah mencoba, auth gagal dilewati.
{
  const candidates = [
    cand("penuh", 100),
    cand("sudah-coba", 0),
    { ...cand("auth-gagal", 0), authOk: false },
    cand("tersedia", 99),
  ];
  const j = { ...job("f"), attempts: ["sudah-coba"] };
  assert.equal(pickWorker(j, candidates).uuid, "tersedia");
  assert.equal(pickWorker(j, candidates.slice(0, 3)), null);
}

// 6) State rotasi korup dari storage dinormalisasi, yang valid dipertahankan.
{
  assert.deepEqual(parseRotation(null), emptyRotation());
  assert.deepEqual(parseRotation("rusak"), emptyRotation());
  const parsed = parseRotation({
    seq: 7, lastAssignedSeq: { w1: 7, w2: "x" },
    lastAssignedUuid: "w1", lastAssignedIndex: 0,
  });
  assert.equal(parsed.seq, 7);
  assert.deepEqual(parsed.lastAssignedSeq, { w1: 7 });
  assert.equal(parsed.lastAssignedUuid, "w1");
}

// 7) Koordinator/Muse utama TIDAK PERNAH ditugaskan, walau paling
//    longgar kuotanya dan belum pernah mencoba; daftar tambahan dari
//    konfigurasi bridge juga dilewati. Regresi 19 Des 2026: timeout
//    failover melempar job balik ke koordinator yang kuotanya habis.
{
  const coordinator = DEFAULT_EXCLUDED_WORKER_IDS[0];
  assert.equal(coordinator, "f57b7c2d-f74b-419d-ab05-f4b8fe8cf532");
  const candidates = [cand(coordinator, 0), cand("worker", 99)];
  assert.equal(pickWorker(job("k"), candidates).uuid, "worker");
  assert.equal(pickWorker(job("k2"), [cand(coordinator, 0)]), null);
  // Tambahan terlarang dari panel/config ikut dilewati.
  const withExtra = [cand(coordinator, 0), cand("terlarang", 0), cand("worker", 99)];
  assert.equal(
    pickWorker(job("k3"), withExtra, undefined, { excludedUuids: ["terlarang"] }).uuid,
    "worker",
  );
  // Normalisasi storage/input: default selalu ada, duplikat/kosong dibuang,
  // config lama tanpa field tetap mendapat default koordinator.
  assert.deepEqual(parseExcludedWorkerIds(undefined), [coordinator]);
  assert.deepEqual(parseExcludedWorkerIds([coordinator, " x ", "", "x"]), [coordinator, "x"]);
  assert.deepEqual(parseExcludedWorkerIds("a, b;c"), [coordinator, "a", "b", "c"]);
}

// 8) Regresi pileup antar tick (19 Des 2026: 10/12 claimed ke satu
//    worker): salinan lokal BASI (queued, assignee kosong, updatedAtMs
//    lama) yang datang SETELAH salinan queue claimed tidak boleh
//    menghapus in-flight dari hitungan. Urutan gabungan pemanggil
//    bridge adalah [...queue.jobs, ...videoJobs].
{
  const queueJobs = [
    { ...job("a"), status: "claimed", assignee: "sibuk", updatedAtMs: 2000 },
    { ...job("b"), status: "claimed", assignee: "sibuk", updatedAtMs: 2000 },
  ];
  const staleLocal = [
    { ...job("a"), status: "queued", assignee: null, updatedAtMs: 1000 },
    { ...job("b"), status: "queued", assignee: null, updatedAtMs: 1000 },
  ];
  const counts = inFlightCounts([...queueJobs, ...staleLocal]);
  assert.equal(counts.get("sibuk"), 2);
  // Worker penuh karena hitungan queue terbaca: job baru ke worker lain.
  const candidates = [cand("sibuk", 0), cand("longgar", 90)];
  assert.equal(
    pickWorker(job("c"), candidates, undefined,
      { jobs: [...queueJobs, ...staleLocal], rotation: emptyRotation() }).uuid,
    "longgar",
  );
  // Kebalikannya: salinan lokal claimed lebih segar dari queue queued
  // lama (writeback queue gagal) tetap terhitung in-flight.
  const localClaimed = [
    { ...job("a"), status: "claimed", assignee: "sibuk", updatedAtMs: 3000 },
    { ...job("b"), status: "claimed", assignee: "sibuk", updatedAtMs: 3000 },
  ];
  assert.equal(inFlightCounts([...staleLocal, ...localClaimed]).get("sibuk"), 2);
  // Timestamp seri: salinan in-flight menang atas bukan in-flight.
  const tie = [
    { ...job("a"), status: "claimed", assignee: "sibuk", updatedAtMs: 2000 },
    { ...job("a"), status: "queued", assignee: null, updatedAtMs: 2000 },
  ];
  assert.equal(inFlightCounts(tie).get("sibuk"), 1);
  // Status generating juga in-flight.
  assert.equal(inFlightCounts([
    { ...job("g"), status: "generating", assignee: "sibuk" },
  ]).get("sibuk"), 1);
}

// 9) Batas in-flight: satu-satunya worker eligible yang sudah pegang 2
//    job tidak ditambah lagi (null), walau attempts membuat worker lain
//    tidak eligible — job menunggu, bukan numpuk jadi 3, 4, ... 10.
{
  const candidates = [cand("satu-satunya", 0), cand("sudah-coba", 0)];
  const jobs = [
    { ...job("a"), status: "claimed", assignee: "satu-satunya" },
    { ...job("b"), status: "claimed", assignee: "satu-satunya" },
  ];
  const j = { ...job("c"), attempts: ["sudah-coba"] };
  assert.equal(pickWorker(j, candidates, undefined, { jobs }), null);
  // Batas bisa dinaikkan eksplisit pemanggil bila memang diinginkan.
  assert.equal(
    pickWorker(j, candidates, undefined, { jobs, maxInFlightPerWorker: 3 }).uuid,
    "satu-satunya",
  );
}

console.log("select.test: semua lolos");
