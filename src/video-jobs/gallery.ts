// Galeri hasil video: kumpulkan lampiran video dari semua grup + job bridge
// yang selesai, kelompokkan per agen/worker. Logika murni, bisa dites.
import type { VideoJob } from "./protocol";

export interface GalleryVideo {
  id: string;
  url: string;
  agent: string; // nama agen/worker pengirim
  groupName: string;
  label: string; // niche/produk atau nama file
  createdAtMs: number;
  source: "grup" | "bridge";
}

export interface GalleryGroup {
  agent: string;
  videos: GalleryVideo[];
}

interface MediaLike { kind?: string | null; url: string; mimeType?: string | null; name?: string | null }
interface MessageLike {
  id: string; senderName?: string | null; createdAtMs: number; media?: MediaLike[] | null;
}
interface GroupLike { id: string; name: string; messages: MessageLike[] }

export function isVideoMedia(m: MediaLike): boolean {
  if (!m.url) return false;
  if ((m.kind ?? "").toLowerCase() === "video") return true;
  if ((m.mimeType ?? "").toLowerCase().startsWith("video/")) return true;
  return /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(m.url) || /\.(mp4|webm|mov|m4v)$/i.test(m.name ?? "");
}

export function collectGalleryVideos(
  groups: GroupLike[],
  jobs: VideoJob[],
  agentName: (uuid: string | null) => string,
): GalleryGroup[] {
  const seen = new Set<string>();
  const byAgent = new Map<string, GalleryVideo[]>();
  const add = (v: GalleryVideo) => {
    if (!v.url || seen.has(v.url)) return;
    seen.add(v.url);
    const list = byAgent.get(v.agent) ?? [];
    list.push(v);
    byAgent.set(v.agent, list);
  };
  for (const g of groups) {
    for (const msg of g.messages) {
      for (const m of msg.media ?? []) {
        if (!isVideoMedia(m)) continue;
        add({
          id: `${g.id}:${msg.id}:${m.url}`,
          url: m.url,
          agent: msg.senderName?.trim() || "Agen tidak dikenal",
          groupName: g.name,
          label: m.name?.trim() || "Video hasil generate",
          createdAtMs: msg.createdAtMs,
          source: "grup",
        });
      }
    }
  }
  for (const job of jobs) {
    if ((job.status !== "done" && job.status !== "delivered") || !job.resultFile) continue;
    if (!/^https?:\/\//.test(job.resultFile)) continue;
    add({
      id: `job:${job.id}`,
      url: job.resultFile,
      agent: agentName(job.assignee),
      groupName: "Bridge antar-Muse",
      label: [job.niche, job.product].filter(Boolean).join(" · ") || job.id,
      createdAtMs: job.updatedAtMs,
      source: "bridge",
    });
  }
  return [...byAgent.entries()]
    .map(([agent, videos]) => ({
      agent,
      videos: videos.sort((a, b) => b.createdAtMs - a.createdAtMs),
    }))
    .sort((a, b) => (b.videos[0]?.createdAtMs ?? 0) - (a.videos[0]?.createdAtMs ?? 0));
}

// --- Download galeri: helper murni (seleksi + nama file), UI di main.ts ---

/** Semua video dari semua grup, urutan tampil galeri. */
export function allVideos(groups: GalleryGroup[]): GalleryVideo[] {
  return groups.flatMap((g) => g.videos);
}

/** Video terpilih saja, tetap urutan tampil galeri; id tak dikenal diabaikan. */
export function selectedVideos(
  groups: GalleryGroup[],
  selectedIds: Iterable<string>,
): GalleryVideo[] {
  const selected = new Set(selectedIds);
  return allVideos(groups).filter((v) => selected.has(v.id));
}

/**
 * Balik status pilih satu video. Mengembalikan Set BARU (input tidak diubah).
 * `force` untuk menyamakan dengan status checkbox: true = pilih, false = lepas.
 */
export function toggleSelection(
  selectedIds: Iterable<string>,
  id: string,
  force?: boolean,
): Set<string> {
  const next = new Set(selectedIds);
  if (force ?? !next.has(id)) next.add(id);
  else next.delete(id);
  return next;
}

/** True bila ada video dan semuanya terpilih. */
export function isAllSelected(
  groups: GalleryGroup[],
  selectedIds: Iterable<string>,
): boolean {
  const videos = allVideos(groups);
  if (!videos.length) return false;
  const selected = new Set(selectedIds);
  return videos.every((v) => selected.has(v.id));
}

/** Pilih semua; bila sudah semua terpilih, kosongkan pilihan. */
export function toggleSelectAll(
  groups: GalleryGroup[],
  selectedIds: Iterable<string>,
): Set<string> {
  if (isAllSelected(groups, selectedIds)) return new Set();
  return new Set(allVideos(groups).map((v) => v.id));
}

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v)$/i;

function sanitizeFilenamePart(raw: string, maxLen: number): string {
  const clean = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // buang diakritik hasil NFKD
    .replace(VIDEO_EXT_RE, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-") // spasi, "·", "/", ":", dll -> "-"
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  if (clean.length <= maxLen) return clean;
  // Potong tapi tetap unik: tambah hash pendek dari teks aslinya.
  let hash = 5381;
  for (let i = 0; i < raw.length; i++) hash = ((hash << 5) + hash + raw.charCodeAt(i)) >>> 0;
  const suffix = `-${hash.toString(36)}`;
  return clean.slice(0, Math.max(1, maxLen - suffix.length)).replace(/[._-]+$/, "") + suffix;
}

/**
 * Nama file unduhan dari label + id, selalu ".mp4" dan aman untuk filesystem
 * (tanpa "/", ":", spasi, atau ".."). Id grup memuat URL di ekornya
 * ("grup:pesan:https://…") — bagian URL dibuang agar nama tetap pendek.
 */
export function downloadFilename(video: Pick<GalleryVideo, "label" | "id">): string {
  const labelPart = sanitizeFilenamePart(video.label ?? "", 48) || "video";
  const idSource = (video.id ?? "").replace(/https?:\/\/\S+/g, "");
  const idPart = sanitizeFilenamePart(idSource, 40);
  return idPart ? `${labelPart}_${idPart}.mp4` : `${labelPart}.mp4`;
}
