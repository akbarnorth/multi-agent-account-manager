import assert from "node:assert";
import {
  allVideos, collectGalleryVideos, downloadFilename, isAllSelected,
  isVideoMedia, selectedVideos, toggleSelectAll, toggleSelection,
} from "./gallery.ts";

assert.equal(isVideoMedia({ kind: "video", url: "https://x/a" }), true);
assert.equal(isVideoMedia({ kind: "image", url: "https://x/a.mp4" }), true);
assert.equal(isVideoMedia({ kind: "image", url: "https://x/a.jpg" }), false);

const groups = [{
  id: "g1", name: "AI AFFILIATE",
  messages: [
    { id: "m1", senderName: "Abu (Karyawan 14)", createdAtMs: 200,
      media: [{ kind: "video", url: "https://x/1.mp4", name: "gelang.mp4" },
              { kind: "image", url: "https://x/1.jpg" }] },
    { id: "m2", senderName: "Lia (Karyawan 12)", createdAtMs: 300,
      media: [{ kind: "video", url: "https://x/2.mp4" }] },
  ],
}];
const jobs = [
  { id: "tes-001", niche: "gelang", product: "gelang_rantai_gold", status: "done",
    assignee: "uuid-abu", resultFile: "https://x/1.mp4", updatedAtMs: 400 }, // duplikat URL grup
  { id: "tes-002", niche: "snack", product: "vika", status: "delivered",
    assignee: "uuid-lia", resultFile: "https://x/3.mp4", updatedAtMs: 500 },
  { id: "tes-003", niche: "snack", product: "x", status: "queued",
    assignee: null, resultFile: null, updatedAtMs: 600 },
];
const names = { "uuid-abu": "Abu (Karyawan 14)", "uuid-lia": "Lia (Karyawan 12)" };
const gal = collectGalleryVideos(groups, jobs, (u) => names[u] ?? "Worker");
assert.equal(gal.length, 2);
assert.equal(gal[0].agent, "Lia (Karyawan 12)"); // terbaru dulu
assert.equal(gal[0].videos.length, 2);
assert.equal(gal[0].videos[0].label, "snack · vika");
assert.equal(gal[1].videos.length, 1); // duplikat dibuang

// --- download: nama file dari label + id, tersanitasi, selalu .mp4 ---
assert.equal(
  downloadFilename({ label: "snack · vika", id: "job:tes-002" }),
  "snack-vika_job-tes-002.mp4",
);
assert.equal( // ekstensi label tidak dobel; URL di ekor id grup dibuang
  downloadFilename({ label: "gelang.mp4", id: "g1:m1:https://x/1.mp4" }),
  "gelang_g1-m1.mp4",
);
assert.equal( // path traversal / karakter terlarang filesystem dibersihkan
  downloadFilename({ label: "../../etc/passwd", id: "a/b\\c:d*e" }),
  "etc-passwd_a-b-c-d-e.mp4",
);
assert.equal(downloadFilename({ label: "  ", id: "" }), "video.mp4");
assert.equal(downloadFilename({ label: "Kacang Pédas!", id: "job:1" }), "Kacang-Pedas_job-1.mp4");
const longName = downloadFilename({ label: "x".repeat(200), id: `job:${"y".repeat(200)}` });
assert.ok(longName.endsWith(".mp4") && longName.length <= 48 + 1 + 40 + 4, longName);
assert.equal(longName, downloadFilename({ label: "x".repeat(200), id: `job:${"y".repeat(200)}` })); // deterministik
assert.notEqual( // id panjang berbeda tetap beda nama (hash)
  downloadFilename({ label: "v", id: `job:${"y".repeat(200)}a` }),
  downloadFilename({ label: "v", id: `job:${"y".repeat(200)}b` }),
);

// --- download: seleksi ---
const flat = allVideos(gal);
assert.equal(flat.length, 3);
assert.deepEqual(allVideos([]), []);

let sel = new Set();
sel = toggleSelection(sel, flat[2].id);
sel = toggleSelection(sel, flat[0].id);
assert.deepEqual( // urutan tampil galeri, bukan urutan klik; id asing diabaikan
  selectedVideos(gal, [...sel, "tidak-ada"]).map((v) => v.id),
  [flat[0].id, flat[2].id],
);
const before = new Set(sel);
assert.equal(toggleSelection(sel, flat[0].id).has(flat[0].id), false); // lepas
assert.deepEqual(sel, before); // input tidak dimutasi
assert.equal(toggleSelection(sel, flat[1].id, true).has(flat[1].id), true); // force pilih
assert.equal(toggleSelection(sel, flat[0].id, true).has(flat[0].id), true); // force idempoten
assert.equal(toggleSelection(sel, flat[1].id, false).has(flat[1].id), false); // force lepas

assert.equal(isAllSelected(gal, sel), false);
assert.equal(isAllSelected([], new Set()), false);
const all = toggleSelectAll(gal, sel); // sebagian -> semua
assert.equal(isAllSelected(gal, all), true);
assert.equal(selectedVideos(gal, all).length, 3);
assert.equal(toggleSelectAll(gal, all).size, 0); // semua -> kosong
assert.equal(toggleSelectAll([], new Set()).size, 0);
console.log("gallery.test OK");
