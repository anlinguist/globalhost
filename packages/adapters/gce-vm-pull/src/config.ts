// `parts.<name>.release[].config` for `adapter: gce-vm-pull` (docs/PROFILES.md §3, ADR-0022 §8–12). Every value is
// rendered into the release workflow or the VM's systemd units, so each is a closed character set.
import { GLOB_PATTERN, z } from "@globalhost/core";
import { isHealthUrl } from "./health.js";
import { BUCKET_PATTERN, KMS_KEY_VERSION_PATTERN } from "./publish.js";

/** Repo- or release-relative path: no leading `/`, no `.`-prefixed segment (so no `..` and nothing hidden). */
export const REL_PATH_PATTERN = /^(?=.{1,200}$)[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,9}$/;
/** An npm script name, safe to write unquoted in a shell line. */
export const NPM_SCRIPT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;
/** Always packed: the runtime dependency tree and its manifest. */
export const ALWAYS_PACKED = ["package.json", "node_modules"] as const;

const relPath = z.string().regex(REL_PATH_PATTERN, { error: "must be a relative path without `.`-prefixed segments" });

export const gceVmPullConfigSchema = z.strictObject({
  /** The app's public health endpoint, `https://<host>/api/health`; the release observer polls it. */
  healthUrl: z.string().refine(isHealthUrl, { error: "must be https://<host>/api/health with no query, fragment or credentials" }),
  /** The release bucket (infra/factory `vmReleases`). */
  bucket: z.string().regex(BUCKET_PATTERN, { error: "must be a GCS bucket name" }),
  /** The signing key version, `projects/…/locations/…/keyRings/…/cryptoKeys/…/cryptoKeyVersions/<n>`. */
  signingKey: z.string().regex(KMS_KEY_VERSION_PATTERN, { error: "must be a Cloud KMS crypto key version resource name" }),
  /** The SLH-DSA-SHA2-128s key version (ADR-0022 §8a); every release is signed with both and the VM requires both. */
  pqSigningKey: z.string().regex(KMS_KEY_VERSION_PATTERN, { error: "must be a Cloud KMS crypto key version resource name" }),
  build: z.strictObject({
    /** Major Node version for the build; match the VM's. */
    nodeVersion: z.string().regex(/^[1-9][0-9]$/, { error: "must be a major version such as 24" }).default("24"),
    /** npm scripts run in order after `npm ci`, e.g. ["build", "build:server"]. The server must come out as JavaScript. */
    scripts: z.array(z.string().regex(NPM_SCRIPT_PATTERN, { error: "must be an npm script name" })).min(1).max(5).default(["build"]),
    /** What the build produced that the VM runs, e.g. ["dist"]. `package.json` and the runtime `node_modules` are always packed. */
    pack: z.array(relPath).min(1).max(20),
  }),
  /** The server's entry file inside the release, run with `node`, e.g. "dist/server/index.js". */
  entrypoint: relPath.refine((p) => /\.(?:m|c)?js$/.test(p), { error: "must be a .js, .mjs or .cjs file" }),
  /** The loopback port the app listens on; the puller checks health on it. */
  port: z.number().int().min(1024).max(65535),
  /** Where Node lives on the VM. */
  nodePath: z.string().regex(/^\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*node$/, { error: "must be an absolute path to node" }).default("/usr/bin/node"),
  /** Repo-relative globs of anything else that runs with release credentials. Rarely needed. */
  releaseInputs: z.array(z.string().regex(GLOB_PATTERN, { error: "must be a glob" })).max(100).optional(),
}).refine((c) => cryptoKeyOf(c.signingKey) !== cryptoKeyOf(c.pqSigningKey), {
  error: "pqSigningKey must be a different key from signingKey",
  path: ["pqSigningKey"],
});

const cryptoKeyOf = (version: string) => version.slice(0, version.lastIndexOf("/cryptoKeyVersions/"));
export type GceVmPullConfig = z.output<typeof gceVmPullConfigSchema>;
export type GceVmPullConfigInput = z.input<typeof gceVmPullConfigSchema>;
