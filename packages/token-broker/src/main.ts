/** Container entrypoint: validate env, listen, drain on SIGTERM. */
import { readFileSync } from "node:fs";
import { ConfigError, GITHUB_OIDC_JWKS_URL, loadRuntimeConfig, type RuntimeConfig } from "./config.js";
import { gcsClaimRun } from "./gcs-once.js";
import { JwksCache } from "./jwks.js";
import { jsonLogger } from "./log.js";
import { createBroker } from "./server.js";

// Cloud Run sends SIGTERM and allows 10 s before SIGKILL.
const SHUTDOWN_GRACE_MS = 8_000;

let config: RuntimeConfig;
try {
  // The key is read once from the secret volume and kept in memory; it is never put in the environment.
  config = loadRuntimeConfig(process.env, (path) => readFileSync(path, "utf8"));
} catch (err) {
  const message = err instanceof ConfigError ? err.message : "invalid configuration";
  jsonLogger("ERROR", "token-broker refusing to start", { reason: "config", detail: message });
  process.exit(1);
}

const keys = new JwksCache({ url: GITHUB_OIDC_JWKS_URL, log: jsonLogger });
const broker = createBroker({
  config: config.broker,
  keys,
  appPrivateKey: config.appPrivateKey,
  ...(config.broker.oncePerRun ? { claimRun: gcsClaimRun(config.broker.oncePerRun) } : {}),
  ...(config.mergeAppPrivateKey === undefined ? {} : { mergeAppPrivateKey: config.mergeAppPrivateKey }),
  log: jsonLogger,
});
broker.server.listen(config.port, () => {
  jsonLogger("INFO", "token-broker listening", {
    port: config.port,
    audience: config.broker.audience,
    repositories: config.broker.repositories.length,
  });
});

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  jsonLogger("INFO", "token-broker shutting down", { signal });
  broker.shutdown(SHUTDOWN_GRACE_MS).then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
