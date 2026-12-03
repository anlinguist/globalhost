// The release bucket's objects (ADR-0022 §8). The VM puller (templates/gce-vm-pull/deploy/globalhost-pull.mjs) parses
// the same shapes with the same strictness; test/puller.test.ts runs both ends against each other.
//
//   releases/<sha>/release.tgz     the build job's tarball
//   releases/<sha>/manifest.json   the exact bytes that were signed (canonical JSON, below)
//   releases/<sha>/manifest.sig    the DER-encoded ECDSA P-256 / SHA-256 signature over manifest.json, from Cloud KMS
//   releases/<sha>/manifest.sig.slhdsa  the SLH-DSA-SHA2-128s (FIPS 205, pure) signature over the same bytes, from
//                                  Cloud KMS. The VM requires both (ADR-0022 §8a)
//   current.json                   { repo, sha, seq }: an unsigned pointer to the release the VM should run
//
// The signed manifest is `{ repo, sha, sha256 }` plus `seq` and `previous`. `seq` is one more than the last release's:
// the VM refuses a release whose `seq` isn't higher than any it has installed, so a replayed older release (or a
// rewound `current.json`) can't roll it back. `previous` records the commit this release was checked to descend from.
import { z } from "@globalhost/core";

export const SHA_PATTERN = /^[0-9a-f]{40}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export const MANIFEST_VERSION = 1;
export const POINTER_OBJECT = "current.json";
/**
 * Created (create-only) by the first release and never by another: if `current.json` is ever missing while this
 * exists, the bucket's history was cut and the signer refuses rather than start over at `seq` 1.
 */
export const GENESIS_OBJECT = "genesis.json";
export const releasePrefix = (sha: string) => `releases/${sha}/`;
export const tarballObject = (sha: string) => `${releasePrefix(sha)}release.tgz`;
export const manifestObject = (sha: string) => `${releasePrefix(sha)}manifest.json`;
export const signatureObject = (sha: string) => `${releasePrefix(sha)}manifest.sig`;
export const pqSignatureObject = (sha: string) => `${releasePrefix(sha)}manifest.sig.slhdsa`;

/**
 * DER SubjectPublicKeyInfo header for an SLH-DSA-SHA2-128s key (RFC 9909: id-slh-dsa-sha2-128s, 2.16.840.1.101.3.4.3.20,
 * no parameters) followed by a BIT STRING of the 32-byte FIPS 205 public key (PK.seed || PK.root). Cloud KMS exports
 * PQC public keys only in that raw form (`publicKeyFormat=NIST_PQC`); Node imports SPKI. The puller has the same bytes.
 */
export const SLH_DSA_SHA2_128S_SPKI_PREFIX = Buffer.from("3030300b0609608648016503040314032100", "hex");
export const SLH_DSA_SHA2_128S_PUBLIC_KEY_BYTES = 32;

const seq = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const ManifestSchema = z.strictObject({
  v: z.literal(MANIFEST_VERSION),
  repo: z.string().regex(REPO_PATTERN),
  sha: z.string().regex(SHA_PATTERN),
  sha256: z.string().regex(SHA256_PATTERN),
  seq,
  previous: z.string().regex(SHA_PATTERN).nullable(),
});
export type Manifest = z.output<typeof ManifestSchema>;

export const PointerSchema = z.strictObject({
  repo: z.string().regex(REPO_PATTERN),
  sha: z.string().regex(SHA_PATTERN),
  seq,
});
export type Pointer = z.output<typeof PointerSchema>;

/** The bytes that are signed. Fixed key order and a closed character set, so the encoding is canonical. */
export function manifestBytes(m: Manifest): Buffer {
  const v = ManifestSchema.parse(m);
  return Buffer.from(JSON.stringify({ v: v.v, repo: v.repo, sha: v.sha, sha256: v.sha256, seq: v.seq, previous: v.previous }));
}

export function pointerBytes(p: Pointer): Buffer {
  const v = PointerSchema.parse(p);
  return Buffer.from(`${JSON.stringify({ repo: v.repo, sha: v.sha, seq: v.seq })}\n`);
}
