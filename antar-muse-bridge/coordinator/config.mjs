import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "../pc-client/client.mjs";

export async function loadCoordinatorConfig() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let fileEnv = {};
  try { fileEnv = parseEnv(await fs.readFile(path.join(here, ".env"), "utf8")); } catch { /* env only */ }
  const cfg = { ...fileEnv, ...process.env };
  for (const key of ["SUPABASE_URL", "SUPABASE_SERVICE_KEY", "WORKER_URL", "BRIDGE_TOKEN"]) {
    if (!cfg[key]) throw new Error(`missing ${key} (set in coordinator/.env)`);
  }
  cfg.SUPABASE_URL = cfg.SUPABASE_URL.replace(/\/$/, "");
  cfg.WORKER_URL = cfg.WORKER_URL.replace(/\/$/, "");
  cfg.TELEGRAM_CHAT_ID = cfg.TELEGRAM_CHAT_ID || "6713847668";
  cfg.TELEGRAM_HELPER =
    cfg.TELEGRAM_HELPER ||
    path.join(process.env.HOME || "", "workspace/custom-connectors/custom.telegram-bot/bin/telegram.py");
  return cfg;
}
