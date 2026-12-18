// Bridge GitHub-queue: koordinator (VM) <-> aplikasi di HP user.
// Koordinator menulis queue/jobs.json (+ still base64 .txt) ke repo via
// connector GitHub; aplikasi polling file itu, dispatch job queued ke grup
// worker otomatis, lalu mengupload video hasil ke results/<id>.mp4 dan
// memperbarui status di queue/jobs.json. Koordinator polling results,
// kompres, kirim Telegram, tandai delivered. User tidak relay apa pun
// setelah sekali paste token di pengaturan aplikasi.
import type { VideoJob } from "./protocol.ts";

export interface BridgeConfig {
  token: string; // fine-grained PAT, hanya repo ini, contents RW. Lokal saja.
  repo: string; // "owner/name"
  groupId: string; // grup "Tim Video Affiliate"
  branch?: string;
  pollMs?: number;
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
    return cfg?.token && cfg?.repo && cfg?.groupId ? cfg : null;
  } catch { return null; }
}
export function saveBridgeConfig(cfg: BridgeConfig | null): void {
  try {
    if (cfg) localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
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
): BridgeJob[] {
  return queue.jobs.filter((j) => {
    if (j.status !== "queued" || j.dispatchedAtMs) return false;
    const localStatus = local instanceof Map ? local.get(j.id) : undefined;
    return localStatus !== "done" && localStatus !== "delivered";
  });
}

/** Gabungkan status lokal (hasil scan REPLY grup) ke queue untuk ditulis balik. */
export function mergeLocalIntoQueue(queue: QueueFile, local: VideoJob[]): { queue: QueueFile; changed: boolean } {
  let changed = false;
  const byId = new Map(local.map((j) => [j.id, j]));
  const jobs = queue.jobs.map((q) => {
    const l = byId.get(q.id);
    if (!l || q.status === "delivered") return q;
    const next: BridgeJob = { ...q, status: l.status, assignee: l.assignee,
      attempts: l.attempts, updatedAtMs: Math.max(q.updatedAtMs, l.updatedAtMs) };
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
    if (!res.ok) throw new Error(`GitHub PUT ${path}: HTTP ${res.status} ${await res.text()}`);
  }
  async putText(path: string, text: string, message: string, sha?: string): Promise<void> {
    return this.putFile(path, textToB64(text), message, sha);
  }
  /** Upload biner (video hasil / still) — base64 via contents API (maks ~100MB). */
  async putBinary(path: string, bytes: Uint8Array, message: string): Promise<void> {
    const existing = await this.getFile(path).catch(() => null);
    return this.putFile(path, b64encode(bytes), message, existing?.sha);
  }
  rawUrl(path: string): string {
    return `https://raw.githubusercontent.com/${this.cfg.repo}/${this.cfg.branch ?? "main"}/${path}`;
  }
}
