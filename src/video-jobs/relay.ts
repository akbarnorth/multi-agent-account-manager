// Jembatan relay video-job ke obrolan grup native aplikasi.
// - dispatch: pilih worker Muse (kuota terbesar) di grup, posting baris
//   "JOB {json}" via command Tauri send_group_message, target hanya worker itu.
//   Still dirujuk di field job.still (path/URL); lampiran biner ke grup belum
//   didukung command native, jadi worker mengambil still dari referensi itu.
// - scan: baca pesan grup, parse baris "REPLY {json}" di mana pun dalam teks,
//   terapkan ke antrean job; untuk "done" tanpa file, ambil lampiran video
//   pertama dari pesan yang sama sebagai resultFile (URL media grup).
// - failover: balasan "limit" mengantrekan ulang job; dispatch berikutnya
//   memilih akun lain (attempts tercatat di job).
import type { AccountKey, GroupChatRecord, ManagerSnapshot } from "../types.ts";
import {
  applyReply,
  decodeReply,
  encodeJobMessage,
  makeJob,
  type VideoJob,
} from "./protocol.ts";
import { pickWorker, toCandidate } from "./select.ts";

export type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const STORAGE_KEY = "maam.videoJobs.v1";

export function loadJobs(): VideoJob[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as VideoJob[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveJobs(jobs: VideoJob[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(jobs));
  } catch {
    /* storage penuh/tidak tersedia: antrean tetap di memori sesi ini */
  }
}

/** Akun Muse anggota grup yang bisa jadi worker. */
export function groupWorkerCandidates(snapshot: ManagerSnapshot, group: GroupChatRecord) {
  const memberKeys = new Set(group.members.map((m) => `${m.providerId}:${m.uuid}`));
  return snapshot.accounts
    .filter((a) => a.providerId === "muse" && memberKeys.has(`${a.providerId}:${a.uuid}`))
    .map(toCandidate);
}

export interface DispatchResult {
  job: VideoJob;
  workerUuid: string;
  workerAlias: string;
}

/**
 * Posting satu job ke grup, ditargetkan ke worker terpilih saja.
 * Mengembalikan null bila tidak ada worker eligible (semua limit/sudah coba).
 */
export async function dispatchJobToGroup(
  invoke: InvokeFn,
  snapshot: ManagerSnapshot,
  groupId: string,
  job: VideoJob,
): Promise<DispatchResult | null> {
  const group = snapshot.groupChats.find((g) => g.id === groupId);
  if (!group) throw new Error(`grup tidak ditemukan: ${groupId}`);
  const worker = pickWorker(job, groupWorkerCandidates(snapshot, group));
  if (!worker) return null;
  const target: AccountKey = { providerId: "muse", uuid: worker.uuid };
  const assigned: VideoJob = {
    ...job,
    // Langsung claimed (bukan queued): job yang sudah terposting ke grup
    // tidak boleh dianggap menunggu dispatch lagi di tick berikutnya.
    status: "claimed",
    assignee: worker.uuid,
    attempts: job.attempts.includes(worker.uuid)
      ? job.attempts : [...job.attempts, worker.uuid],
    updatedAtMs: Date.now(),
  };
  await invoke("send_group_message", {
    groupId,
    content: encodeJobMessage(assigned),
    targetMembers: [target],
    autoChannels: null,
  });
  return { job: assigned, workerUuid: worker.uuid, workerAlias: worker.alias };
}

export async function createAndDispatch(
  invoke: InvokeFn,
  snapshot: ManagerSnapshot,
  groupId: string,
  input: { id: string; niche: string; product: string; still: string; prompt: string; rules: string[] },
): Promise<DispatchResult | null> {
  return dispatchJobToGroup(invoke, snapshot, groupId, makeJob(input));
}

/** Parse semua baris REPLY dalam teks pesan (worker kadang menambah teks lain). */
export function extractReplies(content: string) {
  const replies = [];
  for (const line of content.split(/\r?\n/)) {
    const idx = line.indexOf("REPLY ");
    if (idx === -1) continue;
    const reply = decodeReply(line.slice(idx).trim());
    if (reply) replies.push(reply);
  }
  return replies;
}

/**
 * Terapkan balasan dari seluruh pesan grup ke antrean job.
 * Idempoten: pesan yang sama diproses ulang tidak mengubah hasil akhir
 * (claim hanya dari queued, delivered tidak disentuh).
 * Mengembalikan { jobs, changed, completed } — completed = job yang baru done
 * dengan resultFile (URL media grup atau path dari REPLY) untuk intake.
 */
export function scanGroupReplies(
  group: GroupChatRecord,
  jobs: VideoJob[],
): { jobs: VideoJob[]; changed: boolean; completed: VideoJob[] } {
  let changed = false;
  const completed: VideoJob[] = [];
  const byId = new Map(jobs.map((j) => [j.id, j]));
  for (const msg of group.messages) {
    for (const reply of extractReplies(msg.content)) {
      const job = byId.get(reply.id);
      if (!job) continue;
      let effective = reply;
      if (reply.kind === "done" && !reply.file) {
        const video = (msg.media ?? []).find(
          (m) => m.kind === "video" || (m.mimeType ?? "").startsWith("video/"),
        );
        if (video) effective = { ...reply, file: video.url };
      }
      const next = applyReply(job, effective, msg.createdAtMs || Date.now());
      if (next !== job) {
        byId.set(job.id, next);
        changed = true;
        if (next.status === "done" && job.status !== "done") completed.push(next);
      }
    }
  }
  return { jobs: jobs.map((j) => byId.get(j.id) ?? j), changed, completed };
}

/** Manifest intake untuk scripts/video-coordinator.mjs (unduh resultFile URL lalu kompres+kirim). */
export function intakeManifest(jobs: VideoJob[]): VideoJob[] {
  return jobs.filter((j) => j.status === "done" && j.resultFile && !j.telegramMessageId);
}
