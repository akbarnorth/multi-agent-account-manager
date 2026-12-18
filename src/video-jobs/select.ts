// Pemilihan akun worker berdasarkan sisa kuota + failover saat limit.
import type { AccountRecord } from "../types.ts";
import type { VideoJob } from "./protocol.ts";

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

/**
 * Pilih worker berikutnya untuk job: akun Muse yang login, belum pernah
 * mencoba job ini, dan sisa kuotanya paling besar. Akun dengan kuota
 * terpakai >= 100% dilewati. Kuota tidak diketahui dianggap 50% terpakai
 * (di tengah) agar akun yang jelas longgar tetap diprioritaskan.
 */
export function pickWorker(
  job: VideoJob,
  candidates: WorkerCandidate[],
  excludeUuid?: string,
): WorkerCandidate | null {
  const eligible = candidates.filter(
    (c) =>
      c.authOk &&
      c.uuid !== excludeUuid &&
      !job.attempts.includes(c.uuid) &&
      (c.quotaUsedPercent === null || c.quotaUsedPercent < 100),
  );
  eligible.sort(
    (a, b) => (a.quotaUsedPercent ?? 50) - (b.quotaUsedPercent ?? 50),
  );
  return eligible[0] ?? null;
}

/** Job yang siap dilempar: queued dan belum ada assignee. */
export function nextQueuedJob(jobs: VideoJob[]): VideoJob | null {
  return jobs.find((j) => j.status === "queued" && j.assignee === null) ?? null;
}
