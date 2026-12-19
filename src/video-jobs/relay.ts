// Jembatan relay video-job ke obrolan grup native aplikasi.
// - dispatch: pilih worker Muse di grup secara rotasi (in-flight
//   tersedikit, kuota terkecil, paling lama tidak ditugaskan; state
//   rotasi persisten di localStorage), posting baris
//   "JOB {json}" via command Tauri send_group_message, target hanya worker itu.
//   Still WAJIB terlampir sebagai foto di pesan JOB yang sama (options.
//   attachments): worker tidak bisa membuka URL still, jadi referensi
//   job.still saja tidak cukup.
// - scan: baca pesan grup, parse baris "REPLY {json}" di mana pun dalam teks,
//   terapkan ke antrean job; untuk "done" tanpa file, ambil lampiran video
//   pertama dari pesan yang sama sebagai resultFile (URL media grup).
// - failover: balasan "limit" mengantrekan ulang job; dispatch berikutnya
//   memilih akun lain (attempts tercatat di job).
import type { AccountKey, DirectUploadAttachment, GroupChatRecord, ManagerSnapshot } from "../types.ts";
import {
  applyReply,
  decodeReply,
  encodeJobMessage,
  makeJob,
  type VideoJob,
} from "./protocol.ts";
import {
  emptyRotation,
  parseRotation,
  pickWorker,
  recordAssignment,
  toCandidate,
  type RotationState,
} from "./select.ts";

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

const ROTATION_KEY = "maam.videoJobs.rotation.v1";

/** State rotasi worker persisten: batch berikutnya melanjutkan giliran. */
export function loadRotation(): RotationState {
  try {
    const raw = localStorage.getItem(ROTATION_KEY);
    return raw ? parseRotation(JSON.parse(raw)) : emptyRotation();
  } catch {
    return emptyRotation();
  }
}

export function saveRotation(rotation: RotationState): void {
  try {
    localStorage.setItem(ROTATION_KEY, JSON.stringify(rotation));
  } catch {
    /* storage penuh/tidak tersedia: rotasi sesi ini tetap jalan dari memori */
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
  /** State rotasi setelah assignment ini (sudah dipersistenkan). */
  rotation: RotationState;
}

export interface DispatchOptions {
  /**
   * Job saat ini (lokal + queue) untuk menghitung in-flight per worker.
   * Wajib diisi pemanggil batch: tanpa ini semua job satu tick terlihat
   * sama-sama kosong dan bisa numpuk ke worker yang sama.
   */
  jobs?: VideoJob[];
  /** State rotasi bersama; default dimuat dari localStorage. */
  rotation?: RotationState;
  /** Id worker terlarang tambahan (tersimpan di konfigurasi bridge). */
  excludedWorkerIds?: Iterable<string>;
  /**
   * Foto still job, dilampirkan ke pesan JOB (base64). Worker menerima
   * foto asli di chat-nya; tanpa ini worker hanya melihat URL dan akan
   * meminta fotonya dikirim ulang.
   */
  attachments?: DirectUploadAttachment[];
}

/**
 * Posting satu job ke grup, ditargetkan ke worker terpilih saja.
 * Worker dipilih rotasi adil: in-flight tersedikit, kuota terkecil,
 * paling lama tidak ditugaskan. Mengembalikan null bila tidak ada worker
 * eligible (semua limit/sudah coba).
 */
export async function dispatchJobToGroup(
  invoke: InvokeFn,
  snapshot: ManagerSnapshot,
  groupId: string,
  job: VideoJob,
  options: DispatchOptions = {},
): Promise<DispatchResult | null> {
  const group = snapshot.groupChats.find((g) => g.id === groupId);
  if (!group) throw new Error(`grup tidak ditemukan: ${groupId}`);
  const candidates = groupWorkerCandidates(snapshot, group);
  const rotation = options.rotation ?? loadRotation();
  const worker = pickWorker(job, candidates, undefined, {
    jobs: options.jobs,
    rotation,
    excludedUuids: options.excludedWorkerIds,
  });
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
  const attachments = options.attachments?.length ? options.attachments : null;
  // Instruksi format balasan PERSIS (parser tetap menerima varian manusia
  // "REPLY done — job <id> ..." bila worker menyimpang).
  const replyInstruction =
    `\nBalas PERSIS satu baris JSON ini, tanpa teks lain: ` +
    `REPLY {"v":1,"kind":"claim","id":"${assigned.id}","by":""} saat mulai, ` +
    `REPLY {"v":1,"kind":"done","id":"${assigned.id}","by":"","file":""} + lampiran video saat selesai, ` +
    `REPLY {"v":1,"kind":"limit","id":"${assigned.id}","by":""} kalau kena limit generate, ` +
    `REPLY {"v":1,"kind":"fail","id":"${assigned.id}","by":"","why":"<alasan>"} kalau gagal.`;
  const content = attachments
    ? encodeJobMessage(assigned) +
      "\nFoto still produk TERLAMPIR di pesan ini. Buat videonya dari foto terlampir itu, bukan dari URL di field still." +
      replyInstruction
    : encodeJobMessage(assigned) + replyInstruction;
  await invoke("send_group_message", {
    groupId,
    content,
    targetMembers: [target],
    autoChannels: null,
    attachments,
    // KRITIS: targetedOnly memaksa backend mengirim turn HANYA ke assignee.
    // Tanpa ini mode workflow grup (a2a_relay/review) meneruskan JOB ke
    // anggota lain dan SEMUA akun ikut generate video yang sama.
    targetedOnly: true,
  });
  // Catat giliran hanya setelah pesan benar-benar terkirim, lalu persist
  // supaya dispatch berikutnya (tick/batch/sesi lain) pindah worker.
  recordAssignment(rotation, worker.uuid, candidates.findIndex((c) => c.uuid === worker.uuid));
  saveRotation(rotation);
  return { job: assigned, workerUuid: worker.uuid, workerAlias: worker.alias, rotation };
}

export async function createAndDispatch(
  invoke: InvokeFn,
  snapshot: ManagerSnapshot,
  groupId: string,
  input: { id: string; niche: string; product: string; still: string; prompt: string; rules: string[] },
  options: DispatchOptions = {},
): Promise<DispatchResult | null> {
  return dispatchJobToGroup(invoke, snapshot, groupId, makeJob(input), options);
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
      // Balasan format manusia tidak membawa "by": isi dari sender pesan,
      // fallback assignee job (dispatch targetedOnly, jadi pengirimnya dia).
      let effective = reply.by
        ? reply
        : { ...reply, by: msg.sender?.uuid ?? job.assignee ?? "" };
      if (effective.kind === "done" && !effective.file) {
        const video = (msg.media ?? []).find(
          (m) => m.kind === "video" || (m.mimeType ?? "").startsWith("video/"),
        );
        if (video) effective = { ...effective, file: video.url };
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
