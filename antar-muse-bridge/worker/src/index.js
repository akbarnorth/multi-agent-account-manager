// Antar-Muse bridge v2 — Cloudflare Worker webhook relay.
//
// Role: the only public door. PC clients connect here over WebSocket and
// receive job_available events in realtime (no polling, no GitHub queue,
// no 409 write conflicts — claim is one atomic SQL function in Supabase).
// Coordinator POSTs jobs here; PC uploads result video here; Worker stores
// it in Supabase Storage, marks the job done, broadcasts job_done, and
// optionally POSTs a signed webhook to COORDINATOR_WEBHOOK_URL.
// GET /gallery (Bearer BRIDGE_TOKEN) lists done+delivered jobs with signed
// download URLs (7 days) for the private "results" bucket.
//
// Secrets (wrangler secret put): SUPABASE_URL, SUPABASE_SERVICE_KEY,
// BRIDGE_TOKEN. Optional var: COORDINATOR_WEBHOOK_URL.

import {
  COORDINATOR_WORKER_ID,
  MAX_IN_FLIGHT_PER_WORKER,
  CLAIM_LEASE_MINUTES,
  validateJobInput,
  jobRowFromInput,
  signPayload,
} from "../../shared/protocol.mjs";

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createHandler(deps = {}) {
  const fetchFn = deps.fetchFn || ((...a) => fetch(...a));
  // broadcast(event) -> pushes to all connected PC clients via Durable Object.
  const broadcast = deps.broadcast || (async () => {});

  async function supabase(env, path, init = {}) {
    const res = await fetchFn(`${env.SUPABASE_URL}${path}`, {
      ...init,
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "content-type": "application/json",
        prefer: "return=representation",
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { ok: res.ok, status: res.status, body };
  }

  // Signed download URL for one object in the private "results" bucket.
  // Supabase returns a path relative to /storage/v1 ({"signedURL": "/object/
  // sign/results/<path>?token=..."}); absolutize it. Null on any failure so
  // one missing object never takes the whole gallery down.
  const SIGNED_URL_EXPIRES_IN = 604800; // 7 days, same as stills
  async function signedResultUrl(env, resultPath) {
    if (!resultPath) return null;
    const encoded = resultPath.split("/").map(encodeURIComponent).join("/");
    const r = await supabase(env, `/storage/v1/object/sign/results/${encoded}`, {
      method: "POST",
      body: JSON.stringify({ expiresIn: SIGNED_URL_EXPIRES_IN }),
    });
    const signed = r.ok && r.body ? (r.body.signedURL || r.body.signedUrl) : null;
    if (!signed) return null;
    return signed.startsWith("http") ? signed : `${env.SUPABASE_URL}/storage/v1${signed}`;
  }

  async function galleryItem(env, job) {
    return {
      id: job.id,
      niche: job.niche,
      product: job.product,
      assignee: job.assignee ?? null,
      status: job.status,
      telegram_message_id: job.telegram_message_id ?? null,
      created_at: job.created_at ?? null,
      updated_at: job.updated_at ?? null,
      url: await signedResultUrl(env, job.result_path),
      filename: job.result_path ? job.result_path.split("/").pop() : null,
    };
  }

  async function requeueStaleAndBroadcast(env) {
    const r = await supabase(env, "/rest/v1/rpc/requeue_stale", {
      method: "POST",
      body: JSON.stringify({ p_minutes: CLAIM_LEASE_MINUTES }),
    });
    if (r.ok && Array.isArray(r.body)) {
      for (const job of r.body) await broadcast({ type: "job_available", job });
    }
    return r;
  }

  async function notifyCoordinator(env, event) {
    if (!env.COORDINATOR_WEBHOOK_URL) return "skipped";
    const body = JSON.stringify(event);
    try {
      const res = await fetchFn(env.COORDINATOR_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bridge-signature": await signPayload(env.BRIDGE_TOKEN, body),
        },
        body,
      });
      return res.ok ? "ok" : `failed:${res.status}`;
    } catch {
      return "failed:network";
    }
  }

  return async function handle(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") return json(200, { ok: true, service: "antar-muse-bridge-v2" });

    // WebSocket upgrade for PC clients. Browsers/Node WS cannot set headers,
    // so the token travels in the query string over wss (TLS).
    if (path === "/ws") {
      if (url.searchParams.get("token") !== env.BRIDGE_TOKEN) return json(401, { error: "bad token" });
      if (request.headers.get("upgrade") !== "websocket") return json(426, { error: "websocket required" });
      if (!deps.hubFetch) return json(501, { error: "hub not bound" });
      return deps.hubFetch(request);
    }

    const auth = request.headers.get("authorization") || "";
    if (auth !== `Bearer ${env.BRIDGE_TOKEN}`) return json(401, { error: "bad token" });

    // Coordinator creates a job -> stored -> pushed to PC clients instantly.
    if (request.method === "POST" && path === "/jobs") {
      const input = await request.json().catch(() => null);
      const errors = validateJobInput(input);
      if (errors.length) return json(400, { errors });
      await requeueStaleAndBroadcast(env);
      const r = await supabase(env, "/rest/v1/jobs", {
        method: "POST",
        headers: { prefer: "return=representation,resolution=ignore-duplicates" },
        body: JSON.stringify(jobRowFromInput(input)),
      });
      if (!r.ok) return json(502, { error: "supabase insert failed", detail: r.body });
      const job = Array.isArray(r.body) ? r.body[0] : r.body;
      if (!job) return json(200, { ok: true, duplicate: true, id: input.id });
      await broadcast({ type: "job_available", job });
      return json(201, { ok: true, job });
    }

    const m = path.match(/^\/jobs\/([^/]+)\/(claim|result|report|generating)$/);
    if (request.method === "POST" && m) {
      const [, id, action] = m;
      const jobId = decodeURIComponent(id);

      if (action === "claim") {
        const { worker_id } = await request.json().catch(() => ({}));
        if (!worker_id) return json(400, { error: "worker_id required" });
        if (worker_id === COORDINATOR_WORKER_ID) return json(403, { error: "coordinator cannot take jobs" });
        const r = await supabase(env, "/rest/v1/rpc/claim_job", {
          method: "POST",
          body: JSON.stringify({
            p_job_id: jobId,
            p_worker_id: worker_id,
            p_coordinator_id: COORDINATOR_WORKER_ID,
            p_max_in_flight: MAX_IN_FLIGHT_PER_WORKER,
          }),
        });
        if (!r.ok) return json(502, { error: "claim rpc failed", detail: r.body });
        const job = Array.isArray(r.body) ? r.body[0] : r.body;
        if (!job || !job.id) return json(409, { error: "claim lost or not eligible" });
        await broadcast({ type: "job_claimed", job });
        return json(200, { ok: true, job });
      }

      if (action === "generating") {
        const { worker_id } = await request.json().catch(() => ({}));
        const r = await supabase(
          env,
          `/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}&assignee=eq.${encodeURIComponent(worker_id || "")}&status=eq.claimed`,
          { method: "PATCH", body: JSON.stringify({ status: "generating" }) },
        );
        if (!r.ok || !r.body?.length) return json(409, { error: "not your claimed job" });
        return json(200, { ok: true, job: r.body[0] });
      }

      if (action === "report") {
        const { worker_id, kind, why } = await request.json().catch(() => ({}));
        if (!worker_id || !["limit", "fail"].includes(kind)) {
          return json(400, { error: "worker_id and kind=limit|fail required" });
        }
        const r = await supabase(env, "/rest/v1/rpc/report_failure", {
          method: "POST",
          body: JSON.stringify({ p_job_id: jobId, p_worker_id: worker_id, p_kind: kind, p_why: why || null }),
        });
        if (!r.ok) return json(502, { error: "report rpc failed", detail: r.body });
        const job = Array.isArray(r.body) ? r.body[0] : r.body;
        if (!job || !job.id) return json(409, { error: "not your claimed job" });
        // Immediately offer it to the other workers — failover without polling.
        await broadcast({ type: "job_available", job });
        return json(200, { ok: true, job });
      }

      if (action === "result") {
        const workerId = request.headers.get("x-worker-id") || "";
        const bytes = await request.arrayBuffer();
        if (!bytes.byteLength) return json(400, { error: "empty video body" });
        // Only the assignee may deliver, and only once.
        const cur = await supabase(
          env,
          `/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}&select=id,status,assignee,telegram_message_id`,
        );
        const job = cur.ok && Array.isArray(cur.body) ? cur.body[0] : null;
        if (!job) return json(404, { error: "job not found" });
        if (job.telegram_message_id || job.status === "delivered") {
          return json(200, { ok: true, duplicate: true, id: jobId });
        }
        if (job.assignee !== workerId || !["claimed", "generating"].includes(job.status)) {
          return json(409, { error: "not your claimed job", status: job.status });
        }
        const objectPath = `${jobId}.mp4`;
        const up = await fetchFn(`${env.SUPABASE_URL}/storage/v1/object/results/${objectPath}`, {
          method: "POST",
          headers: {
            apikey: env.SUPABASE_SERVICE_KEY,
            authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
            "content-type": "video/mp4",
            "x-upsert": "true",
          },
          body: bytes,
        });
        if (!up.ok) return json(502, { error: "storage upload failed", status: up.status });
        const r = await supabase(env, `/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "done", result_path: objectPath, error: null }),
        });
        if (!r.ok || !r.body?.length) return json(502, { error: "mark done failed", detail: r.body });
        const doneJob = r.body[0];
        await broadcast({ type: "job_done", job: doneJob });
        const webhook = await notifyCoordinator(env, { type: "job_done", job: doneJob });
        return json(200, { ok: true, job: doneJob, webhook });
      }
    }

    if (request.method === "GET" && path === "/jobs/queued") {
      // One-shot catch-up for a PC client that just (re)connected.
      // Event-driven after that; this is not a polling loop.
      await requeueStaleAndBroadcast(env);
      const r = await supabase(env, "/rest/v1/jobs?status=eq.queued&order=created_at.asc");
      if (!r.ok) return json(502, { error: "supabase query failed", detail: r.body });
      return json(200, { ok: true, jobs: r.body });
    }

    // Gallery: finished videos (done = in Storage, delivered = also sent to
    // Telegram), newest first, each with a 7-day signed download URL.
    // Optional ?limit=1..500 caps how many are signed/returned.
    if (request.method === "GET" && path === "/gallery") {
      const limitParam = url.searchParams.get("limit");
      let limit = null;
      if (limitParam !== null) {
        limit = Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          return json(400, { error: "limit must be an integer 1..500" });
        }
      }
      const select = "id,niche,product,assignee,status,telegram_message_id,created_at,updated_at,result_path";
      const r = await supabase(
        env,
        `/rest/v1/jobs?status=in.(done,delivered)&select=${select}&order=updated_at.desc${limit ? `&limit=${limit}` : ""}`,
      );
      if (!r.ok || !Array.isArray(r.body)) return json(502, { error: "supabase query failed", detail: r.body });
      const jobs = await Promise.all(r.body.map((job) => galleryItem(env, job)));
      return json(200, { ok: true, expires_in: SIGNED_URL_EXPIRES_IN, jobs });
    }

    // Fresh signed URL for one finished job (e.g. gallery link expired).
    const resultUrlMatch = path.match(/^\/jobs\/([^/]+)\/result-url$/);
    if (request.method === "GET" && resultUrlMatch) {
      const jobId = decodeURIComponent(resultUrlMatch[1]);
      const select = "id,niche,product,assignee,status,telegram_message_id,created_at,updated_at,result_path";
      const r = await supabase(env, `/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}&select=${select}`);
      if (!r.ok) return json(502, { error: "supabase query failed", detail: r.body });
      const job = Array.isArray(r.body) ? r.body[0] : null;
      if (!job) return json(404, { error: "job not found" });
      if (!["done", "delivered"].includes(job.status) || !job.result_path) {
        return json(409, { error: "job has no result yet", status: job.status });
      }
      const item = await galleryItem(env, job);
      if (!item.url) return json(502, { error: "signing result url failed" });
      return json(200, { ok: true, expires_in: SIGNED_URL_EXPIRES_IN, job: item });
    }

    return json(404, { error: "not found" });
  };
}

// Durable Object: WebSocket hub for PC clients.
export class Hub {
  constructor(state) {
    this.state = state;
    this.sessions = new Set();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/broadcast") {
      const event = await request.text();
      let sent = 0;
      for (const ws of this.sessions) {
        try { ws.send(event); sent++; } catch { this.sessions.delete(ws); }
      }
      return new Response(JSON.stringify({ ok: true, sent }), {
        headers: { "content-type": "application/json" },
      });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.sessions.add(server);
    const workerId = url.searchParams.get("worker_id") || "unknown";
    server.send(JSON.stringify({ type: "hello", worker_id: workerId, connected: this.sessions.size }));
    server.addEventListener("message", (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (data.type === "ping") server.send(JSON.stringify({ type: "pong", at: Date.now() }));
      } catch { /* ignore non-JSON */ }
    });
    const drop = () => this.sessions.delete(server);
    server.addEventListener("close", drop);
    server.addEventListener("error", drop);
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const hub = env.HUB.get(env.HUB.idFromName("main"));
    const handler = createHandler({
      hubFetch: (req) => hub.fetch(req),
      broadcast: async (event) => {
        await hub.fetch("https://hub/broadcast", {
          method: "POST",
          body: JSON.stringify(event),
        });
      },
    });
    return handler(request, env);
  },
};
