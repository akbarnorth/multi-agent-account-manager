// Pemilihan akun worker: rotasi adil + sisa kuota + failover saat limit.
//
// Bug lama: pickWorker stateless dan hanya mengurutkan kuota. Kuota akun
// sering tidak diketahui (semua dianggap 50) atau belum tersinkron ulang
// selama satu batch, jadi sort stabil selalu mengembalikan kandidat
// pertama yang sama — 18 job satu batch numpuk ke satu worker.
//
// Sekarang urutan prioritasnya:
//   1. in-flight (job claimed yang belum selesai) paling sedikit,
//   2. kuota terpakai paling kecil (tidak diketahui = 50),
//   3. least-recently-assigned (yang paling lama tidak kebagian job),
//   4. round-robin setelah index terakhir yang ditugaskan.
// State rotasi dipersistenkan pemanggil (localStorage di relay.ts) supaya
// batch berikutnya melanjutkan giliran, bukan mulai dari worker pertama lagi.
import type { AccountRecord } from "../types.ts";
import type { VideoJob } from "./protocol.ts";

/**
 * Akun yang TIDAK PERNAH boleh jadi worker: koordinator/Muse utama.
 * Kuota generate-nya yang habis adalah alasan job dilempar ke worker,
 * jadi menugaskan job balik ke dia membuat job nyangkut di claimed
 * (terjadi 19 Des 2026: timeout failover melempar job ke koordinator).
 * Daftar ini selalu berlaku; pemanggil boleh menambah lewat
 * PickWorkerOptions.excludedUuids (tersimpan di konfigurasi bridge),
 * tapi tidak bisa menghapus default ini.
 */
export const DEFAULT_EXCLUDED_WORKER_IDS: readonly string[] = [
  "f57b7c2d-f74b-419d-ab05-f4b8fe8cf532",
];

/** Normalisasi daftar id worker terlarang dari storage/input panel. */
export function parseExcludedWorkerIds(raw: unknown): string[] {
  const ids = new Set<string>(DEFAULT_EXCLUDED_WORKER_IDS);
  const list = Array.isArray(raw) ? raw
    : typeof raw === "string" ? raw.split(/[\s,;]+/) : [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) ids.add(item.trim());
  }
  return [...ids];
}

export interface WorkerCandidate {
  uuid: string;
  alias: string;
  /** Persen kuota TERPAKAI (0-100) dari sinkronisasi kuota aplikasi; null = tidak diketahui. */
  quotaUsedPercent: number | null;
  authOk: boolean;
}

export function toCandidate(account: AccountRecord): WorkerCandidate {
  return {
    uuid: account.uuid,
    alias: account.alias,
    quotaUsedPercent: account.quotaPercent,
    authOk: account.authState === "authenticated" || account.authState === "unknown",
  };
}

/** State rotasi yang dipersistenkan antar batch/sesi. */
export interface RotationState {
  /** Counter assignment yang terus naik; dasar least-recently-assigned. */
  seq: number;
  /** uuid -> seq assignment terakhirnya (tidak ada = belum pernah). */
  lastAssignedSeq: Record<string, number>;
  /** Worker terakhir yang ditugaskan + index-nya di daftar kandidat saat itu. */
  lastAssignedUuid: string | null;
  lastAssignedIndex: number;
}

export function emptyRotation(): RotationState {
  return { seq: 0, lastAssignedSeq: {}, lastAssignedUuid: null, lastAssignedIndex: -1 };
}

/** Normalisasi state dari storage yang mungkin korup/versi lama. */
export function parseRotation(raw: unknown): RotationState {
  if (!raw || typeof raw !== "object") return emptyRotation();
  const r = raw as Partial<RotationState>;
  const lastAssignedSeq: Record<string, number> = {};
  if (r.lastAssignedSeq && typeof r.lastAssignedSeq === "object") {
    for (const [uuid, seq] of Object.entries(r.lastAssignedSeq)) {
      if (typeof seq === "number" && Number.isFinite(seq)) lastAssignedSeq[uuid] = seq;
    }
  }
  return {
    seq: typeof r.seq === "number" && Number.isFinite(r.seq) ? r.seq : 0,
    lastAssignedSeq,
    lastAssignedUuid: typeof r.lastAssignedUuid === "string" ? r.lastAssignedUuid : null,
    lastAssignedIndex:
      typeof r.lastAssignedIndex === "number" && Number.isFinite(r.lastAssignedIndex)
        ? r.lastAssignedIndex : -1,
  };
}

/** Catat assignment ke state rotasi (mutasi + kembalikan state yang sama). */
export function recordAssignment(
  rotation: RotationState,
  uuid: string,
  index: number,
): RotationState {
  rotation.seq += 1;
  rotation.lastAssignedSeq[uuid] = rotation.seq;
  rotation.lastAssignedUuid = uuid;
  rotation.lastAssignedIndex = index;
  return rotation;
}

/**
 * Batas job in-flight per worker. Generate satu video <10 menit dan
 * worker mengerjakan berurutan, jadi 2 memberi ruang antre satu job
 * tanpa menumpuk belasan job ke satu akun (terjadi 19 Des 2026:
 * 10 dari 12 job claimed ke worker yang sama). Job yang tidak kebagian
 * worker di bawah batas tetap queued dan didispatch tick berikutnya
 * setelah ada yang done/timeout — bukan dipaksakan ke worker penuh.
 */
export const MAX_IN_FLIGHT_PER_WORKER = 2;

function isInFlight(job: VideoJob): boolean {
  return !!job.assignee
    && (job.status === "claimed" || job.status === "generating"
      || job.status === "queued");
}

/**
 * Hitung job in-flight per worker dari daftar job saat ini.
 * In-flight = claimed/generating, atau queued yang sudah punya assignee
 * (format lama).
 * Job duplikat (id sama dari queue + daftar lokal) dihitung sekali dari
 * salinan PALING SEGAR (updatedAtMs terbesar) — bukan kemunculan
 * terakhir: salinan lokal basi (queued/assignee kosong sisa reset lama)
 * tidak boleh menimpa status claimed dari queue antar tick, karena itu
 * membuat in-flight worker terlihat 0 dan job berikutnya numpuk lagi
 * ke worker yang sama. Timestamp seri: salinan in-flight menang atas
 * salinan bukan in-flight, supaya job claimed tidak hilang dari hitungan.
 */
export function inFlightCounts(jobs: VideoJob[]): Map<string, number> {
  const byId = new Map<string, VideoJob>();
  for (const job of jobs) {
    const prev = byId.get(job.id);
    if (!prev
      || job.updatedAtMs > prev.updatedAtMs
      || (job.updatedAtMs === prev.updatedAtMs
        && isInFlight(job) && !isInFlight(prev))) {
      byId.set(job.id, job);
    }
  }
  const counts = new Map<string, number>();
  for (const job of byId.values()) {
    if (!isInFlight(job)) continue;
    counts.set(job.assignee!, (counts.get(job.assignee!) ?? 0) + 1);
  }
  return counts;
}

export interface PickWorkerOptions {
  /** Job saat ini, untuk menghitung in-flight per worker. */
  jobs?: VideoJob[];
  /** State rotasi persisten (least-recently-assigned + round-robin). */
  rotation?: RotationState;
  /** Id worker tambahan yang dilarang ditugaskan (di luar default koordinator). */
  excludedUuids?: Iterable<string>;
  /**
   * Batas in-flight per worker (default MAX_IN_FLIGHT_PER_WORKER).
   * Worker yang sudah mencapai batas dilewati; bila semua eligible
   * penuh, kembalikan null supaya job tetap queued untuk tick berikut.
   */
  maxInFlightPerWorker?: number;
}

/**
 * Pilih worker berikutnya untuk job: akun Muse yang login, belum pernah
 * mencoba job ini, kuota terpakai < 100%, in-flight di bawah batas
 * (default 2), lalu diurutkan in-flight
 * tersedikit -> kuota terkecil -> paling lama tidak ditugaskan ->
 * round-robin setelah index terakhir. Tanpa jobs/rotation (pemanggil
 * lama) perilakunya seperti dulu: kuota terkecil, kandidat pertama saat seri.
 */
export function pickWorker(
  job: VideoJob,
  candidates: WorkerCandidate[],
  excludeUuid?: string,
  options: PickWorkerOptions = {},
): WorkerCandidate | null {
  const inFlight = options.jobs ? inFlightCounts(options.jobs) : new Map<string, number>();
  const rotation = options.rotation ?? emptyRotation();
  const excluded = new Set<string>([
    ...DEFAULT_EXCLUDED_WORKER_IDS,
    ...(options.excludedUuids ?? []),
  ]);
  const maxInFlight = options.maxInFlightPerWorker ?? MAX_IN_FLIGHT_PER_WORKER;
  const eligible = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(
      ({ candidate: c }) =>
        c.authOk &&
        !excluded.has(c.uuid) &&
        c.uuid !== excludeUuid &&
        !job.attempts.includes(c.uuid) &&
        (inFlight.get(c.uuid) ?? 0) < maxInFlight &&
        (c.quotaUsedPercent === null || c.quotaUsedPercent < 100),
    );
  // Jarak round-robin dari index terakhir yang ditugaskan (wrap-around);
  // worker terakhir sendiri jaraknya paling jauh agar giliran berpindah.
  const roundRobinDistance = (index: number) =>
    candidates.length === 0
      ? 0
      : (index - rotation.lastAssignedIndex - 1 + candidates.length) % candidates.length;
  eligible.sort((a, b) => {
    const byInFlight =
      (inFlight.get(a.candidate.uuid) ?? 0) - (inFlight.get(b.candidate.uuid) ?? 0);
    if (byInFlight !== 0) return byInFlight;
    const byQuota =
      (a.candidate.quotaUsedPercent ?? 50) - (b.candidate.quotaUsedPercent ?? 50);
    if (byQuota !== 0) return byQuota;
    const byRecency =
      (rotation.lastAssignedSeq[a.candidate.uuid] ?? 0) -
      (rotation.lastAssignedSeq[b.candidate.uuid] ?? 0);
    if (byRecency !== 0) return byRecency;
    return roundRobinDistance(a.index) - roundRobinDistance(b.index);
  });
  return eligible[0]?.candidate ?? null;
}

/** Job yang siap dilempar: queued dan belum ada assignee. */
export function nextQueuedJob(jobs: VideoJob[]): VideoJob | null {
  return jobs.find((j) => j.status === "queued" && j.assignee === null) ?? null;
}
