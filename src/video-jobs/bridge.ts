// Bridge GitHub-queue: koordinator (VM) <-> aplikasi di HP user.
// Koordinator menulis queue/jobs.json (+ still base64 .txt) ke repo via
// connector GitHub; aplikasi polling file itu, dispatch job queued ke grup
// worker otomatis, lalu mengupload video hasil ke results/<id>.mp4 dan
// memperbarui status di queue/jobs.json. Koordinator polling results,
// kompres, kirim Telegram, tandai delivered. User tidak relay apa pun
// setelah sekali paste token di pengaturan aplikasi.
import type { VideoJob } from "./protocol.ts";
import { parseExcludedWorkerIds } from "./select.ts";

export interface BridgeConfig {
  token: string; // fine-grained PAT, hanya repo ini, contents RW. Lokal saja.
  repo: string; // "owner/name"
  groupId: string; // grup "Tim Video Affiliate"
  branch?: string;
  pollMs?: number;
  /**
   * Id akun yang tidak boleh ditugaskan job (koordinator/Muse utama +
   * tambahan dari panel). Dipersistenkan di localStorage bersama config;
   * config lama tanpa field ini otomatis mendapat default koordinator.
   */
  excludedWorkerIds?: string[];
}

export interface QueueFile {
  v: 1;
  jobs: BridgeJob[];
}
export type BridgeJob = VideoJob & {
  stillB64?: string; // path file .txt base64 still di repo (koordinator push teks)
  dispatchedAtMs?: number | null;
};

const CFG_KEY = "maam.videoBridge.v1";
export function loadBridgeConfig(): BridgeConfig | null {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    const cfg = raw ? (JSON.parse(raw) as BridgeConfig) : null;
    if (!cfg?.token || !cfg?.repo || !cfg?.groupId) return null;
    return { ...cfg, excludedWorkerIds: parseExcludedWorkerIds(cfg.excludedWorkerIds) };
  } catch { return null; }
}
export function saveBridgeConfig(cfg: BridgeConfig | null): void {
  try {
    if (cfg) localStorage.setItem(CFG_KEY, JSON.stringify({
      ...cfg, excludedWorkerIds: parseExcludedWorkerIds(cfg.excludedWorkerIds),
    }));
    else localStorage.removeItem(CFG_KEY);
  } catch { /* abaikan */ }
}

export function parseQueue(text: string): QueueFile {
  const parsed = JSON.parse(text) as QueueFile;
  if (parsed.v !== 1 || !Array.isArray(parsed.jobs)) throw new Error("queue/jobs.json tidak valid");
  return parsed;
}

/**
 * Job yang harus didispatch aplikasi sekarang: queued & belum pernah dispatch.
 * Job lokal basi (mis. sisa JOB manual / claim lama dengan id sama) TIDAK
 * memblokir dispatch selama queue bilang belum dispatched — kecuali lokal
 * sudah done/delivered (hasilnya tinggal diupload, jangan generate ulang).
 * localIds lama (Set) tetap diterima untuk kompatibilitas tes/pemanggil lama,
 * tapi pemanggil baru mengirim Map id->status lokal.
 */
export function pendingDispatch(
  queue: QueueFile,
  local: Set<string> | Map<string, string>,
  dispatchedIds: Set<string> = new Set(),
): BridgeJob[] {
  return queue.jobs.filter((j) => {
    // Sudah pernah terkirim ke grup (assignee/dispatchedAtMs terisi, atau
    // tercatat di penyimpanan lokal aplikasi) -> JANGAN posting ulang,
    // walau status queue masih "queued" dan writeback sebelumnya gagal.
    if (j.status !== "queued" || j.dispatchedAtMs || j.assignee) return false;
    if (dispatchedIds.has(j.id)) return false;
    const localStatus = local instanceof Map ? local.get(j.id) : undefined;
    return localStatus !== "claimed" && localStatus !== "generating"
      && localStatus !== "done" && localStatus !== "delivered";
  });
}

const DISPATCHED_KEY = "maam.videoBridge.dispatched.v1";
/** Id job yang sudah pernah diposting ke grup oleh aplikasi ini (persisten). */
export function loadDispatchedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(DISPATCHED_KEY);
    const parsed = raw ? (JSON.parse(raw) as string[]) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch { return new Set(); }
}
export function markDispatched(id: string): void {
  try {
    const ids = loadDispatchedIds();
    ids.add(id);
    localStorage.setItem(DISPATCHED_KEY, JSON.stringify([...ids]));
  } catch { /* abaikan */ }
}
export function unmarkDispatched(id: string): void {
  try {
    const ids = loadDispatchedIds();
    ids.delete(id);
    localStorage.setItem(DISPATCHED_KEY, JSON.stringify([...ids]));
  } catch { /* abaikan */ }
}

/**
 * Reset antrean oleh koordinator: job di queue kembali queued tanpa
 * assignee/dispatchedAtMs DAN updatedAtMs-nya lebih baru dari job lokal.
 * Artinya koordinator sengaja melepas assignment lama (mis. semua job
 * numpuk di satu worker) supaya aplikasi dispatch ulang / bagi rata.
 * Tanpa penanganan ini, catatan dispatched lokal + status claimed lokal
 * memblokir dispatch ulang selamanya, dan merge menulis balik claimed.
 */
export function isQueueReset(q: BridgeJob, local: VideoJob | undefined): boolean {
  return q.status === "queued" && !q.assignee && !q.dispatchedAtMs
    && !!local && q.updatedAtMs > local.updatedAtMs;
}

/**
 * Terapkan reset antrean ke job lokal: status kembali queued, assignee
 * dilepas, attempts/resultFile mengikuti queue, updatedAtMs disamakan
 * dengan queue (supaya reset yang sama tidak terdeteksi berulang).
 * Mengembalikan id yang ter-reset; pemanggil wajib unmarkDispatched(id)
 * untuk tiap id itu. Job tanpa lokal tapi id-nya masih tercatat dispatched
 * juga dianggap reset (catatan basi harus dibersihkan, kalau tidak job
 * tidak akan pernah didispatch); job baru biasa tidak ikut ter-reset.
 */
export function applyQueueResets(
  queue: QueueFile,
  local: VideoJob[],
  dispatchedIds: Set<string> = new Set(),
): { jobs: VideoJob[]; resetIds: string[] } {
  const queueById = new Map(queue.jobs.map((q) => [q.id, q]));
  const localById = new Map(local.map((j) => [j.id, j]));
  const resetIds: string[] = [];
  for (const q of queue.jobs) {
    const l = localById.get(q.id);
    if (isQueueReset(q, l)
      || (q.status === "queued" && !q.assignee && !q.dispatchedAtMs
        && !l && dispatchedIds.has(q.id)))
      resetIds.push(q.id);
  }
  if (!resetIds.length) return { jobs: local, resetIds };
  const resetSet = new Set(resetIds);
  const jobs = local.map((j) => {
    if (!resetSet.has(j.id)) return j;
    const q = queueById.get(j.id)!;
    return { ...j, status: "queued" as const, assignee: null,
      attempts: [...q.attempts], resultFile: q.resultFile,
      updatedAtMs: q.updatedAtMs };
  });
  return { jobs, resetIds };
}

/**
 * Batas waktu job claimed tanpa hasil: worker yang diam (tidak membalas
 * done/limit/fail) tidak boleh menahan job selamanya. 15 menit memberi
 * ruang worker yang memegang 2 job berurutan (generate satu video <10
 * menit), tapi job yang benar-benar nyangkut dilempar ke worker lain.
 */
export const CLAIM_TIMEOUT_MS = 15 * 60_000;

/**
 * Antrekan ulang job claimed yang melewati batas waktu tanpa hasil.
 * attempts tetap mencatat worker lama supaya rotasi memilih worker lain;
 * pemanggil wajib unmarkDispatched(id) untuk tiap id yang ter-requeue.
 * Job yang lokalnya sudah done/delivered/failed atau hasil results/-nya
 * sudah terupload TIDAK disentuh (hasilnya tinggal diintake, bukan
 * generate ulang). Balasan done worker lama yang datang belakangan tetap
 * diterima scan REPLY, jadi tidak ada video jadi yang terbuang.
 */
export function requeueTimedOutJobs(
  queue: QueueFile,
  local: VideoJob[],
  nowMs = Date.now(),
  timeoutMs = CLAIM_TIMEOUT_MS,
): { queue: QueueFile; jobs: VideoJob[]; requeuedIds: string[] } {
  const localById = new Map(local.map((j) => [j.id, j]));
  const requeuedIds: string[] = [];
  const jobs = queue.jobs.map((q) => {
    const l = localById.get(q.id);
    const localDone = l && (l.status === "done" || l.status === "delivered"
      || l.status === "failed");
    if (q.status !== "claimed" || !q.dispatchedAtMs
      || nowMs - q.dispatchedAtMs <= timeoutMs
      || localDone || q.resultFile?.startsWith("results/")) return q;
    requeuedIds.push(q.id);
    const attempts = q.assignee && !q.attempts.includes(q.assignee)
      ? [...q.attempts, q.assignee] : [...q.attempts];
    return { ...q, status: "queued" as const, assignee: null,
      dispatchedAtMs: null, attempts, updatedAtMs: nowMs };
  });
  if (!requeuedIds.length) return { queue, jobs: local, requeuedIds };
  const requeuedSet = new Set(requeuedIds);
  const queueById = new Map(jobs.map((q) => [q.id, q]));
  const localJobs = local.map((j) => {
    if (!requeuedSet.has(j.id)) return j;
    const q = queueById.get(j.id)!;
    return { ...j, status: "queued" as const, assignee: null,
      attempts: [...q.attempts], updatedAtMs: nowMs };
  });
  return { queue: { v: 1, jobs }, jobs: localJobs, requeuedIds };
}

/** Tandai job sudah terkirim ke worker: status claimed + dispatchedAtMs. */
export function markQueueDispatched(
  queue: QueueFile, id: string, workerUuid: string, still: string, nowMs = Date.now(),
): QueueFile {
  return { v: 1, jobs: queue.jobs.map((q) => q.id === id
    ? { ...q, status: "claimed" as const, dispatchedAtMs: nowMs,
        assignee: workerUuid, still, updatedAtMs: nowMs }
    : q) };
}

/** Gabungkan status lokal (hasil scan REPLY grup) ke queue untuk ditulis balik. */
export function mergeLocalIntoQueue(queue: QueueFile, local: VideoJob[]): { queue: QueueFile; changed: boolean } {
  let changed = false;
  const byId = new Map(local.map((j) => [j.id, j]));
  const jobs = queue.jobs.map((q) => {
    const l = byId.get(q.id);
    if (!l || q.status === "delivered") return q;
    // Reset koordinator lebih baru dari lokal: queue menang apa adanya,
    // jangan tulis balik status claimed/assignee lama dari lokal.
    if (isQueueReset(q, l)) return q;
    const next: BridgeJob = { ...q, status: l.status, assignee: l.assignee,
      attempts: l.attempts, updatedAtMs: Math.max(q.updatedAtMs, l.updatedAtMs) };
    // dispatchedAtMs tidak boleh hilang/berkurang saat merge; job yang sudah
    // punya assignee tapi dispatchedAtMs kosong (writeback lama gagal)
    // di-backfill supaya tidak didispatch ulang.
    if (l.status === "queued" && !l.assignee && q.status === "claimed") {
      next.dispatchedAtMs = null; // limit/failover: boleh dispatch ke worker lain
    } else if (!next.dispatchedAtMs && (next.assignee || l.status === "claimed")) {
      next.dispatchedAtMs = l.updatedAtMs;
    }
    if (l.status === "done" && q.resultFile?.startsWith("results/")) next.resultFile = q.resultFile;
    else if (l.resultFile && q.status !== "done") next.resultFile = l.resultFile;
    if (JSON.stringify(next) !== JSON.stringify(q)) changed = true;
    return next;
  });
  return { queue: { v: 1, jobs }, changed };
}

function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function textToB64(text: string): string {
  return b64encode(new TextEncoder().encode(text));
}

/** PUT contents API ditolak 409: sha file sudah berubah (penulis lain
 *  — koordinator push reset/job baru — menang balapan antara GET dan PUT). */
export class GitHubPutConflictError extends Error {
  readonly status = 409;
  constructor(path: string, detail: string) {
    super(`GitHub PUT ${path}: HTTP 409 ${detail}`);
    this.name = "GitHubPutConflictError";
  }
}

/**
 * Dipanggil saat PUT kena 409 dengan isi+sha file TERBARU. Kembalikan teks
 * baru hasil re-merge status lokal ke isi terbaru itu (retry memakai sha
 * terbaru), atau null bila tidak ada lagi yang perlu ditulis.
 */
export type PutTextConflictResolver = (
  fresh: { text: string; sha: string },
) => string | null | Promise<string | null>;

export class GitHubQueueClient {
  private cfg: BridgeConfig;
  private fetchFn: typeof fetch;
  constructor(cfg: BridgeConfig,
    fetchFn: typeof fetch = (input, init) => fetch(input, init)) {
    this.cfg = cfg;
    // Jangan simpan fetch global tanpa bind: this.fetchFn(...) di webview
    // melempar "Illegal invocation" karena this-nya bukan Window.
    this.fetchFn = (input, init) => fetchFn.call(globalThis, input, init);
  }
  private url(path: string) {
    return `https://api.github.com/repos/${this.cfg.repo}/contents/${path}`;
  }
  private headers() {
    return { Authorization: `Bearer ${this.cfg.token}`, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28" };
  }
  async getFile(path: string): Promise<{ text: string; sha: string } | null> {
    const res = await this.fetchFn(`${this.url(path)}?ref=${this.cfg.branch ?? "main"}`,
      { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub GET ${path}: HTTP ${res.status}`);
    const data = (await res.json()) as { content: string; sha: string; encoding?: string };
    if (!data.content) throw new Error(`GitHub GET ${path}: isi kosong (file >1MB?)`);
    const bin = atob(data.content.replace(/\n/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return { text: new TextDecoder().decode(bytes), sha: data.sha };
  }
  async putFile(path: string, contentB64: string, message: string, sha?: string): Promise<void> {
    const res = await this.fetchFn(this.url(path), {
      method: "PUT", headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ message, content: contentB64, branch: this.cfg.branch ?? "main",
        ...(sha ? { sha } : {}) }),
    });
    if (!res.ok) {
      const detail = await res.text();
      if (res.status === 409) throw new GitHubPutConflictError(path, detail);
      throw new Error(`GitHub PUT ${path}: HTTP ${res.status} ${detail}`);
    }
  }
  /**
   * Tulis teks; bila kena 409 (sha berubah di tengah jalan) dan ada
   * onConflict: refetch file segar, resolver re-merge status lokal ke isi
   * segar itu, lalu retry PUT dengan sha segar — maks maxAttempts percobaan
   * total. Tanpa resolver, 409 dilempar apa adanya (perilaku lama).
   */
  async putText(path: string, text: string, message: string, sha?: string,
    onConflict?: PutTextConflictResolver, maxAttempts = 3): Promise<void> {
    let currentText = text;
    let currentSha = sha;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.putFile(path, textToB64(currentText), message, currentSha);
      } catch (err) {
        if (!(err instanceof GitHubPutConflictError) || !onConflict
          || attempt >= maxAttempts) throw err;
        const fresh = await this.getFile(path);
        if (!fresh) throw err;
        const next = await onConflict(fresh);
        if (next === null) return; // isi segar sudah sesuai, tidak usah tulis
        currentText = next;
        currentSha = fresh.sha;
      }
    }
  }
  /** Upload biner (video hasil / still) — base64 via contents API (maks ~100MB).
   *  Kena 409 (file berubah antara GET sha dan PUT): refetch sha, retry 3x. */
  async putBinary(path: string, bytes: Uint8Array, message: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const existing = await this.getFile(path).catch(() => null);
      try {
        return await this.putFile(path, b64encode(bytes), message, existing?.sha);
      } catch (err) {
        if (!(err instanceof GitHubPutConflictError) || attempt >= 3) throw err;
      }
    }
  }
  rawUrl(path: string): string {
    return `https://raw.githubusercontent.com/${this.cfg.repo}/${this.cfg.branch ?? "main"}/${path}`;
  }
}
