// Tes relay: dispatch memilih worker kuota terbesar, scan REPLY + media, failover.
import assert from "node:assert";
import { makeJob } from "./protocol.ts";
import { dispatchJobToGroup, extractReplies, scanGroupReplies } from "./relay.ts";

const acc = (uuid, quotaPercent) => ({
  providerId: "muse", uuid, alias: uuid, quotaPercent, authState: "authenticated",
});
const group = {
  id: "g1", name: "Tim Video", members: [
    { providerId: "muse", uuid: "w1" }, { providerId: "muse", uuid: "w2" },
  ], messages: [],
};
const snapshot = { accounts: [acc("w1", 90), acc("w2", 20)], groupChats: [group] };
const calls = [];
const invoke = async (cmd, args) => { calls.push([cmd, args]); return {}; };

const job = makeJob({ id: "j1", niche: "gelang", product: "Rantai Gold", still: "still.jpg", prompt: "goyang", rules: ["9:16"] });
const res = await dispatchJobToGroup(invoke, snapshot, "g1", job);
assert.equal(res.workerUuid, "w2"); // kuota terpakai terkecil
assert.equal(calls[0][0], "send_group_message");
assert.deepEqual(calls[0][1].targetMembers, [{ providerId: "muse", uuid: "w2" }]);
assert.equal(calls[0][1].targetedOnly, true, "JOB wajib targetedOnly: hanya assignee yang generate");
assert.ok(calls[0][1].content.startsWith("JOB {"));

// REPLY done tanpa file -> ambil lampiran video pesan
group.messages = [{
  id: "m1", role: "assistant", sender: null, senderName: "w2", createdAtMs: 1, status: "done",
  targets: [], error: null,
  content: 'siap\nREPLY {"v":1,"kind":"done","id":"j1","by":"w2","file":""}',
  media: [{ kind: "video", url: "https://cdn.example/v.mp4", mimeType: "video/mp4" }],
}];
let scan = scanGroupReplies(group, [res.job]);
assert.equal(scan.jobs[0].status, "done");
assert.equal(scan.jobs[0].resultFile, "https://cdn.example/v.mp4");
assert.equal(scan.completed.length, 1);
// idempoten
scan = scanGroupReplies(group, scan.jobs);
assert.equal(scan.completed.length, 0);

// limit -> antre lagi, dispatch berikutnya ke akun lain
group.messages = [{ ...group.messages[0], content: 'REPLY {"v":1,"kind":"limit","id":"j1","by":"w2"}', media: [] }];
scan = scanGroupReplies(group, [res.job]);
assert.equal(scan.jobs[0].status, "queued");
const res2 = await dispatchJobToGroup(invoke, snapshot, "g1", scan.jobs[0]);
assert.equal(res2.workerUuid, "w1");
assert.equal(extractReplies("x\nREPLY {bad}\nREPLY {\"v\":1,\"kind\":\"claim\",\"id\":\"j1\",\"by\":\"w1\"}").length, 1);

// Rotasi batch: 6 job, 3 worker kuota tidak diketahui -> tiap worker 2 job,
// bukan semua numpuk ke worker pertama (regresi batch 18 job satu assignee).
{
  const batchSnapshot = {
    accounts: [acc("a1", null), acc("a2", null), acc("a3", null)],
    groupChats: [{
      id: "g2", name: "Batch", messages: [],
      members: ["a1", "a2", "a3"].map((uuid) => ({ providerId: "muse", uuid })),
    }],
  };
  const jobs = [];
  let rotation;
  const picked = [];
  for (let i = 0; i < 6; i++) {
    const j = makeJob({ id: `b${i}`, niche: "snack", product: `p${i}`, still: "s.jpg", prompt: "p", rules: ["9:16"] });
    const r = await dispatchJobToGroup(invoke, batchSnapshot, "g2", j, { jobs, rotation });
    rotation = r.rotation;
    picked.push(r.workerUuid);
    jobs.push(r.job);
  }
  assert.deepEqual(picked, ["a1", "a2", "a3", "a1", "a2", "a3"]);
  assert.equal(rotation.lastAssignedUuid, "a3");
  assert.equal(rotation.seq, 6);
}
// Lampiran foto still ikut terkirim di pesan JOB (worker tidak bisa buka URL)
{
  const att = [{ name: "j9.jpg", mimeType: "image/jpeg", dataBase64: "aGVsbG8=", size: 5 }];
  const j9 = makeJob({ id: "j9", niche: "gelang", product: "p", still: "https://x/j9.jpg", prompt: "p", rules: ["9:16"] });
  await dispatchJobToGroup(invoke, snapshot, "g1", j9, { attachments: att });
  const call = calls[calls.length - 1];
  assert.deepEqual(call[1].attachments, att);
  assert.ok(call[1].content.startsWith("JOB {"));
  assert.ok(call[1].content.includes("TERLAMPIR"));
  // tanpa lampiran: attachments null, konten JOB murni
  const j10 = makeJob({ id: "j10", niche: "gelang", product: "p", still: "s.jpg", prompt: "p", rules: [] });
  await dispatchJobToGroup(invoke, snapshot, "g1", j10);
  const call2 = calls[calls.length - 1];
  assert.equal(call2[1].attachments, null);
  assert.ok(!call2[1].content.includes("TERLAMPIR"));
}
// Format manusia worker (kasus nyata tes-001): REPLY done — job <id> ... + video
{
  const human = extractReplies(
    "REPLY claim — job tes-001 (gelang_rantai_gold) mulai gw generate\n" +
    "REPLY done — job tes-001 (gelang_rantai_gold) selesai: video 9:16 10 detik",
  );
  assert.equal(human.length, 2);
  assert.deepEqual(human.map((r) => [r.kind, r.id]), [["claim", "tes-001"], ["done", "tes-001"]]);
  assert.equal(extractReplies("REPLY limit — job 20261218-snack_x kena limit")[0].kind, "limit");
  assert.equal(extractReplies("REPLY fail — job j7 gagal generate")[0].kind, "fail");
  const jobT = { ...makeJob({ id: "tes-001", niche: "gelang", product: "gelang_rantai_gold", still: "s.jpg", prompt: "p", rules: [] }), status: "claimed", assignee: "w2", attempts: ["w2"] };
  group.messages = [{
    id: "m9", role: "assistant", sender: { providerId: "muse", uuid: "w2" }, senderName: "w2",
    createdAtMs: 2, status: "done", targets: [], error: null,
    content: "REPLY done — job tes-001 (gelang_rantai_gold) selesai: video vertikal 9:16, tepat 10 detik",
    media: [{ kind: "video", url: "https://cdn.example/tes-001.mp4", mimeType: "video/mp4" }],
  }];
  const s = scanGroupReplies(group, [jobT]);
  assert.equal(s.jobs[0].status, "done");
  assert.equal(s.jobs[0].resultFile, "https://cdn.example/tes-001.mp4");
  assert.equal(s.jobs[0].assignee, "w2");
  assert.equal(s.completed.length, 1);
  // instruksi format REPLY persis ikut di pesan JOB
  assert.ok(calls[0][1].content.includes('REPLY {"v":1,"kind":"done"'));
}
console.log("relay.test: semua lolos");
