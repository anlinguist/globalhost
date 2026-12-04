/**
 * globalhost-ghost entry point (Cloud Run). Configuration comes from the environment (config.ts); credentials only from
 * the metadata server (Google) and Workload Identity Federation (Anthropic). Logs are JSON lines on stdout.
 */
import { createServer } from "node:http";
import { JwksCache } from "@globalhost/access-guard";
import { ANTHROPIC_AUDIENCE, anthropicClient, sdkGhostApi } from "./agents.js";
import { Attachments } from "./attachments.js";
import { Budget } from "./budget.js";
import { ConfigError, loadConfig } from "./config.js";
import { Conversations } from "./conversations.js";
import { gcsStore, kmsSecretVault, MetadataCredentials } from "./gcp.js";
import { McpGrant } from "./grant.js";
import { Harness } from "./harness.js";
import { jsonLogger as log } from "./log.js";
import { Memory } from "./memory.js";
import { createHandler } from "./server.js";
import { PreviewShots } from "./shots.js";

function main(): void {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    log("ERROR", "bad configuration", { variable: e instanceof ConfigError ? e.message : "unknown" });
    process.exit(1);
  }
  const now = Date.now;
  const creds = new MetadataCredentials();
  const store = gcsStore(cfg.controlBucket, creds);
  const vault = kmsSecretVault({ secret: cfg.grantSecret, kmsKey: cfg.kmsKey, creds });
  const grant = new McpGrant(cfg, { vault, store, mcpFetch: (u, i) => fetch(u, i), now, log });
  const api = sdkGhostApi(anthropicClient(cfg.anthropic, () => creds.identityToken(ANTHROPIC_AUDIENCE)));
  const attachments = new Attachments(store, now);
  const harness = new Harness({
    cfg,
    api,
    grant,
    budget: new Budget(store, cfg.limits.ghostDailyUsd, now),
    memory: new Memory(store, now),
    conversations: new Conversations(store, now),
    attachments,
    shots: new PreviewShots(cfg.previewBuckets),
    log,
    now,
  });
  const keys = new JwksCache({ url: `https://${cfg.accessTeam}/cdn-cgi/access/certs` });
  const server = createServer(createHandler({ cfg, keys, grant, harness, attachments, log, now }));
  server.requestTimeout = (cfg.limits.turnSeconds + 60) * 1000;
  const sweeper = setInterval(() => void harness.sweep().catch(() => undefined), 60_000);
  server.listen(cfg.port, () => log("INFO", "listening", { port: cfg.port }));
  process.on("SIGTERM", () => {
    clearInterval(sweeper);
    server.close();
    // Sessions are deleted on the way out; GitHub holds everything that matters.
    void harness.sweepAll().finally(() => process.exit(0));
  });
}

main();
