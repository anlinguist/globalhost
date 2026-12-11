import type { z } from "zod";
import { BINDING_INPUT_PATTERN, DESCRIPTOR_ID_PATTERN, GLOB_PATTERN, PREVIEW_KINDS, PREVIEW_OUTPUT_PATTERN } from "./schema.js";

export type PreviewKind = (typeof PREVIEW_KINDS)[number];

/** What the validator needs to know about a profile. P1-03's `Profile` extends it. */
export interface ProfileDescriptor {
  id: string;
  /** Validates `parts.<name>.config`. Must be synchronous. */
  configSchema: z.ZodType;
  /**
   * `needsEnvironments`: whether a hosted preview (kind `url`) of this profile deploys into the product's declared
   * `environments`. Default true; a profile whose previews run somewhere `environments` doesn't describe sets false,
   * and the validator then asks for no `dev` or `prod` on its account.
   */
  preview: { kinds: PreviewKind[]; outputs: string[]; inputs: string[]; needsEnvironments?: boolean };
  release: { allowedAdapters: string[] };
  /** `immutable`: part-relative globs the validator adds to `guardrails.immutable`, scoped to each part using the profile. */
  guardrails?: { immutable: string[] };
}

/**
 * The three release-safety guarantees of ADR-0015 §9 (ADR-0033), as an adapter declares them for one config.
 * - `buildDeploySplit`: the build runs with no prod or deploy credentials, and a separate deploy step consumes only
 *   the built artifact (checked by digest).
 * - `stagedRollout`: the new version takes a fraction of traffic first, gated by synthetic health checks.
 * - `autoRollback`: a failed health check or a failed deploy step puts the previous version back without a human.
 */
export interface ReleaseSafety {
  buildDeploySplit: boolean;
  stagedRollout: boolean;
  autoRollback: boolean;
}

export const RELEASE_SAFETY_KEYS = ["buildDeploySplit", "stagedRollout", "autoRollback"] as const satisfies ReadonlyArray<keyof ReleaseSafety>;

/** What the validator needs to know about a deploy adapter. P1-03's `DeployAdapter` extends it. */
export interface AdapterDescriptor {
  id: string;
  /** Validates `parts.<name>.release[i].config`. Must be synchronous. */
  configSchema: z.ZodType;
  /**
   * Which ADR-0015 §9 guarantees this adapter gives for `cfg` (the output of `configSchema`). Pure and synchronous.
   * Leaving it out declares none: `globalhost validate` refuses L3 for any part releasing through the adapter.
   */
  releaseSafety?(cfg: unknown): ReleaseSafety;
}

/**
 * Generic so callers that registered full `Profile`/`DeployAdapter` objects (the runner, the CLI) get them back
 * typed; the validator only needs the descriptor fields.
 */
export interface Registry<P extends ProfileDescriptor = ProfileDescriptor, A extends AdapterDescriptor = AdapterDescriptor> {
  profile(id: string): P | undefined;
  adapter(id: string): A | undefined;
  profiles(): P[];
  adapters(): A[];
}

function checkId(kind: string, id: unknown): void {
  if (typeof id !== "string" || !DESCRIPTOR_ID_PATTERN.test(id)) {
    throw new Error(`${kind} id ${JSON.stringify(id)} must match ${DESCRIPTOR_ID_PATTERN}`);
  }
}

function checkNames(what: string, names: readonly string[], pattern: RegExp): void {
  for (const name of names) {
    if (!pattern.test(name)) throw new Error(`${what} ${JSON.stringify(name)} must match ${pattern}`);
  }
}

/**
 * Builds the registry the validator checks profile and adapter ids against. Core never imports a profile or
 * adapter (CLAUDE.md #1); the caller (the CLI) passes them in. Throws on duplicate or malformed ids.
 */
export function createRegistry<P extends ProfileDescriptor, A extends AdapterDescriptor>(
  profiles: readonly P[],
  adapters: readonly A[],
): Registry<P, A> {
  const profileMap = new Map<string, P>();
  const adapterMap = new Map<string, A>();
  for (const p of profiles) {
    checkId("profile", p.id);
    if (profileMap.has(p.id)) throw new Error(`duplicate profile id ${JSON.stringify(p.id)}`);
    checkNames(`profile ${p.id}: preview kind`, p.preview.kinds, new RegExp(`^(?:${PREVIEW_KINDS.join("|")})$`));
    checkNames(`profile ${p.id}: preview output`, p.preview.outputs, PREVIEW_OUTPUT_PATTERN);
    checkNames(`profile ${p.id}: preview input`, p.preview.inputs, BINDING_INPUT_PATTERN);
    checkNames(`profile ${p.id}: allowed adapter`, p.release.allowedAdapters, DESCRIPTOR_ID_PATTERN);
    checkNames(`profile ${p.id}: immutable glob`, p.guardrails?.immutable ?? [], GLOB_PATTERN);
    profileMap.set(p.id, p);
  }
  for (const a of adapters) {
    checkId("adapter", a.id);
    if (adapterMap.has(a.id)) throw new Error(`duplicate adapter id ${JSON.stringify(a.id)}`);
    adapterMap.set(a.id, a);
  }
  return {
    profile: (id) => profileMap.get(id),
    adapter: (id) => adapterMap.get(id),
    profiles: () => [...profileMap.values()],
    adapters: () => [...adapterMap.values()],
  };
}
