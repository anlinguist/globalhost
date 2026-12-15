// Hosted previews (PLAN P1-11, ARCHITECTURE §2.6, ADR-0007 as amended by ADR-0016).
//
// Factory side (globalhost-factory): the image registry the access-guard sidecar is published to, and the WIF
// providers for the image workflow and each product's preview workflow.
// Edge (Cloudflare, `globalhost.ai`): wildcard DNS, the router Worker and its route, one Access application
// for the owner plus a service token for CI screenshots.
// Per product (its `<product>-dev` project only): preview image registry, deployer and runtime identities,
// one `<product>-<part>-preview` Cloud Run service per hosted part, the public screenshot bucket, and the
// Access service token as secrets. Nothing here has any role on a prod project.
import { createHash } from "node:crypto";
import * as cloudflare from "@pulumi/cloudflare";
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import type { CloudflareConfig, FactoryConfig, PreviewProduct } from "./config.js";
import { createDevStorage } from "./dev-storage.js";
import { createGhostAppAccess } from "./ghost-app.js";
import { createSiteAccess } from "./site.js";
import { evalKeyForRouter, hopKeyForRouter, SHARE_CRON, SHARE_EVAL_LABEL, SHARES_KV_TITLE } from "./sharing.js";
import { createWorkerPreview, routerWorkerBindings } from "./worker-previews.js";

/** GitHub Pages host for the owner's account; the factory repo publishes ship-page/ there (ADR-0025 §4). */
export const SHIP_PAGE_PAGES_HOST = "anlinguist.github.io";

export const IMAGES_REPO = "globalhost-images";
export const IMAGES_PROVIDER_ID = "globalhost-images";
export const IMAGE_WORKFLOW = ".github/workflows/access-guard-image.yml";
/** Every workflow allowed to publish images: each builds one factory image from this public repo. */
export const IMAGE_WORKFLOWS = [
  IMAGE_WORKFLOW,
  ".github/workflows/token-broker-image.yml",
  ".github/workflows/ghost-image.yml",
] as const;
/** The product repo's deploy/teardown workflow. It runs from the default branch (workflow_run, pull_request_target). */
export const PREVIEW_WORKFLOW = ".github/workflows/globalhost-preview.yml";
/** GitHub environments that pick the identity: deploying, and screenshotting (which runs a browser on PR code). */
export const DEPLOY_ENVIRONMENT = "preview-deploy";
export const SCREENSHOT_ENVIRONMENT = "preview-screenshots";
export const ROUTER_SCRIPT = "globalhost-preview-router";
/** The port Cloud Run sends traffic to (the guard) and the one the app listens on behind it. */
export const GUARD_PORT = 8080;
export const APP_PORT = 3000;
export const GUARD_HEALTH_PATH = "/__guard/healthz";
/**
 * Runs as the app container until the first preview deploy replaces it. It must listen on APP_PORT by itself: Cloud
 * Run reserves PORT, and the guard owns 8080. Each deploy resets command and args to the app image's own.
 */
export const PLACEHOLDER_APP_IMAGE = "docker.io/library/busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
export const PLACEHOLDER_APP_ARGS = ["httpd", "-f", "-p", String(APP_PORT), "-h", "/tmp"];

export const PREVIEW_DEV_APIS = [
  "artifactregistry.googleapis.com",
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "identitytoolkit.googleapis.com",
  "run.googleapis.com",
  "secretmanager.googleapis.com",
  "storage.googleapis.com",
] as const;

/** What the cleanup identity holds on the preview service: read it and change its traffic. Nothing project-wide. */
export const CLEANUP_TAG_PERMISSIONS = ["run.services.get", "run.services.update"] as const;
/**
 * What it holds on the dev project for the authorized domains. These can't be limited below the whole Identity
 * Platform config. `serviceusage` is for the quota-project header: its home project is the factory, not this one.
 */
export const CLEANUP_DOMAIN_PERMISSIONS = ["firebaseauth.configs.get", "firebaseauth.configs.update", "serviceusage.services.use"] as const;

export const previewProviderId = (p: PreviewProduct) => `${p.product}-preview`;
export const previewServiceName = (p: PreviewProduct, part: string) => `${p.product}-${part}-preview`;
export const screenshotBucketName = (p: PreviewProduct) => `${p.devProject}-previews`;

/**
 * Bump when an apply failed after Cloud Run had created the revision: its name is then taken ("Revision named ... with
 * different configuration already exists"), and the same template would ask for it again. 2: #99's attempt took the
 * first name with a stale app image.
 */
export const PREVIEW_REVISION_GENERATION = 2;

/**
 * The revision name for a preview service's Pulumi-owned template: `<service>-g<10 hex>`, the hash of that template
 * (everything but the revision name). gcloud names the preview workflow's revisions `<service>-<number>-<random>`, so the two never collide.
 */
export function previewRevisionName(service: string, template: unknown, generation = PREVIEW_REVISION_GENERATION): string {
  const h = createHash("sha256").update(JSON.stringify({ generation, template })).digest("hex").slice(0, 10);
  return `${service}-g${h}`;
}

/** Cloud Run's deterministic service host; tagged revisions are `<tag>---<this>`. */
export function serviceBaseHost(service: string, projectNumber: string, region: string): string {
  return `${service}-${projectNumber}.${region}.run.app`;
}

/** A GitHub user ID list as a CEL list literal. IDs are validated numeric, so nothing here can inject. */
const celList = (ids: readonly string[]) => `[${ids.map((id) => `'${id}'`).join(", ")}]`;

/**
 * Only the factory repo's image workflows on main may push images. `job_workflow_ref` pins the workflow files, so
 * another workflow on main (or a PR) can't mint this identity.
 */
export function imagesProviderCondition(config: FactoryConfig, factoryRepoName: string): string {
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${config.factoryRepoId}'`,
    `assertion.ref == 'refs/heads/main'`,
    `assertion.job_workflow_ref in [${IMAGE_WORKFLOWS.map((w) => `'${factoryRepoName}/${w}@refs/heads/main'`).join(", ")}]`,
  ].join(" && ");
}

/**
 * A product's preview identities: only the default branch's copy of the preview workflow (pinned by
 * `job_workflow_ref`), so no PR can change what runs with them. It runs on `workflow_run` after the credential-free
 * PR build, where the actor must be the owner or the factory bot, or on `pull_request_target` for teardown (it only
 * removes things, so anyone closing a PR may trigger it). The job's environment picks the identity.
 */
export function previewProviderCondition(config: FactoryConfig, p: PreviewProduct): string {
  const ref = `refs/heads/${p.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${p.repo.id}'`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${p.repo.name}/${PREVIEW_WORKFLOW}@${ref}'`,
    `assertion.runner_environment == 'github-hosted'`,
    `assertion.environment in ['${DEPLOY_ENVIRONMENT}', '${SCREENSHOT_ENVIRONMENT}']`,
    `(assertion.event_name == 'pull_request_target' || (assertion.event_name == 'workflow_run' && assertion.actor_id in ${celList(config.previewActorIds)}))`,
  ].join(" && ");
}

export interface PreviewInputs {
  config: FactoryConfig;
  factoryRepoName: string;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
  /** Absent until the owner sets it; then the edge (DNS, Worker, Access) is created. */
  cloudflare?: pulumi.Output<CloudflareConfig>;
  /** The built router (packages/preview-router/dist/index.js): one self-contained ES module. */
  routerScript: string;
  /** sa:globalhost-gh-cleanup, which sweeps closed PRs' tags and authorized domains (ADR-0020). */
  cleanupMember: pulumi.Input<string>;
  /** Secret: emails seat cleanup never frees besides the owner's (ADR-0026 §9). */
  previewSeatKeepEmails?: pulumi.Input<string[]>;
  /** Secret: the seat-cleanup API token; without it the cron frees no seats. */
  previewSeatToken?: pulumi.Input<string>;
}

export interface Sharing {
  kvNamespaceId: pulumi.Output<string>;
  hopPrivateKey: pulumi.Output<string>;
  hopPublicKeyPem: pulumi.Output<string>;
  evalPrivateJwk: pulumi.Output<string>;
  evaluateUrl: pulumi.Output<string>;
  keysUrl: pulumi.Output<string>;
}

/**
 * The router's guest-path bindings (packages/preview-router README, Bindings). Keys, emails and the seat token are
 * secret_text and Pulumi secrets whatever their source, so none is ever stored or shown in plain text.
 */
export function routerGuestBindings(a: {
  config: FactoryConfig;
  cf: pulumi.Output<CloudflareConfig>;
  guestAud: pulumi.Input<string>;
  sharing: Pick<Sharing, "kvNamespaceId" | "hopPrivateKey" | "evalPrivateJwk">;
  keepEmails?: pulumi.Input<string[]>;
  seatToken?: pulumi.Input<string>;
}) {
  const { config, cf: c, sharing } = a;
  const repos = Object.fromEntries([...config.previews, ...config.workerPreviews].map((p) => [p.product, p.repo.name]));
  const plain = (name: string, text: pulumi.Input<string>) => ({ type: "plain_text", name, text });
  const secret = (name: string, text: pulumi.Input<string>) => ({ type: "secret_text", name, text: pulumi.secret(text) });
  return [
    { type: "kv_namespace", name: "SHARES", namespaceId: sharing.kvNamespaceId },
    secret("SHARE_HOP_KEY", sharing.hopPrivateKey),
    plain("GUEST_ACCESS_AUD", a.guestAud),
    plain("ACCESS_TEAM_DOMAIN", c.teamDomain),
    plain("SHARE_EPOCH", String(config.shareEpoch)),
    plain("SHIP_PASSKEYS", JSON.stringify(config.shipPasskeys)),
    plain("PREVIEW_REPOS", JSON.stringify(repos)),
    secret("EVAL_SIGNING_KEY", sharing.evalPrivateJwk),
    // Emails are kept out of the repo and out of the dashboard's plain view.
    secret("OWNER_EMAILS", c.ownerEmails.apply((e) => JSON.stringify(e))),
    secret("KEEP_EMAILS", pulumi.output(a.keepEmails ?? []).apply((e) => JSON.stringify(e))),
    ...(a.seatToken !== undefined ? [secret("SEAT_TOKEN", a.seatToken)] : []),
    plain("SEAT_CLEANUP", config.previewSeatCleanup),
    plain("ACCOUNT_ID", c.accountId),
    plain("GUARD_HEALTH_PATH", GUARD_HEALTH_PATH),
  ];
}

export function createPreviews({
  config,
  factoryRepoName,
  pool,
  afterApis,
  cloudflare: cf,
  routerScript,
  cleanupMember,
  previewSeatKeepEmails,
  previewSeatToken,
}: PreviewInputs) {
  const { project, region } = config;
  if (config.workerPreviews.length > 0 && !cf) throw new Error("workerPreviews needs the cloudflare config: the preview Worker and its Access application live on the edge");
  if (config.previewSharing !== "off" && !cf) throw new Error("previewSharing needs the cloudflare config: the guest path lives on the edge");
  const labels = { system: "globalhost", "managed-by": "pulumi" };

  // ── Factory: access-guard image registry + its publisher ──────────────────────────────────────────
  const images = new gcp.artifactregistry.Repository(
    "images",
    {
      project,
      location: region,
      repositoryId: IMAGES_REPO,
      format: "DOCKER",
      // Every product's dev deployer and Cloud Run can read this repo: only images built from this public repo go here.
      description: "Factory-built public images (access-guard, token-broker), readable by every product's dev projects. Nothing private.",
      cleanupPolicyDryRun: false,
      // Tagged images are kept: the pinned accessGuardImage must never be deleted from under the services.
      cleanupPolicies: [
        { id: "keep-newest-10", action: "KEEP", mostRecentVersions: { keepCount: 10 } },
        { id: "untagged-30d", action: "DELETE", condition: { tagState: "UNTAGGED", olderThan: "2592000s" } },
      ],
      labels,
    },
    afterApis,
  );

  const imagesProvider = new gcp.iam.WorkloadIdentityPoolProvider(
    "images-provider",
    {
      project,
      workloadIdentityPoolId: pool.workloadIdentityPoolId,
      workloadIdentityPoolProviderId: IMAGES_PROVIDER_ID,
      displayName: "globalhost image publisher",
      description: "Factory repo main, the *-image.yml workflows only -> sa:globalhost-image-publisher",
      oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
      attributeMapping: {
        "google.subject": "assertion.sub",
        "attribute.repository_id": "assertion.repository_id",
        "attribute.images": "assertion.repository_id",
      },
      attributeCondition: imagesProviderCondition(config, factoryRepoName),
    },
    afterApis,
  );
  const publisher = new gcp.serviceaccount.Account(
    "image-publisher",
    {
      project,
      accountId: "globalhost-image-publisher",
      displayName: "globalhost image publisher (*-image.yml on main)",
      description: "Pushes to Artifact Registry globalhost-images. Nothing else.",
    },
    afterApis,
  );
  new gcp.serviceaccount.IAMMember("image-publisher-wif", {
    serviceAccountId: publisher.name,
    role: "roles/iam.workloadIdentityUser",
    member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.images/${config.factoryRepoId}`,
  });
  new gcp.artifactregistry.RepositoryIamMember("image-publisher-push", {
    project,
    location: region,
    repository: images.name,
    role: "roles/artifactregistry.writer",
    member: pulumi.interpolate`serviceAccount:${publisher.email}`,
  });

  // ── Edge: Access + service token (needed by every product's services and secrets) ─────────────────
  const edge = cf ? createEdge(cf) : undefined;

  // ── Per product, in its dev project ──────────────────────────────────────────────────────────────
  const products = config.previews.map((p) => createProductPreview(p));

  // The Worker is created last: its service map is the products' Cloud Run hosts.
  if (cf && edge) {
    const services = pulumi
      .all(products.map((x) => x.serviceHosts))
      .apply((maps) => JSON.stringify(Object.assign({}, ...maps)));
    const sharing = edge.sharing;
    const workerOrigins = config.workerPreviews.map((w) => createWorkerPreview(cf, w));
    const script = new cloudflare.WorkersScript("preview-router", {
      accountId: cf.accountId,
      scriptName: ROUTER_SCRIPT,
      content: routerScript,
      mainModule: "index.js",
      compatibilityDate: "2026-10-01",
      // Without it a fetch from this Worker to a workers.dev address in the same account answers error 1042 (checked
      // live). Only set once there is such an origin, so nothing changes for a stack without one.
      ...(workerOrigins.length > 0 ? { compatibilityFlags: ["global_fetch_strictly_public"] } : {}),
      bindings: [
        { type: "plain_text", name: "PREVIEW_SERVICES", text: services },
        ...(sharing
          ? routerGuestBindings({
              config,
              cf,
              guestAud: edge.guestAud,
              sharing,
              ...(previewSeatKeepEmails ? { keepEmails: previewSeatKeepEmails } : {}),
              ...(previewSeatToken !== undefined ? { seatToken: previewSeatToken } : {}),
            })
          : []),
        ...(workerOrigins.length > 0
          ? routerWorkerBindings({ origins: workerOrigins, ownerAud: edge.aud, ...(sharing ? {} : { teamDomain: edge.teamDomain }) })
          : []),
      ],
      // Guest requests carry a guest's Access JWT and email: with sharing on, invocation logs (request metadata) are
      // off so they're never stored; the router's own log lines carry counts and hosts only (ADR-0026, Consequences).
      observability: sharing ? { enabled: true, logs: { enabled: true, invocationLogs: false } } : { enabled: true },
    });
    new cloudflare.WorkersRoute("preview-route", {
      zoneId: cf.zoneId,
      pattern: pulumi.interpolate`*.${cf.zone}/*`,
      script: script.scriptName,
    });
    if (sharing) {
      // The hourly record and seat cleanup (ADR-0026 §9). Its own resource: the script resource has no schedules.
      new cloudflare.WorkersCronTrigger("preview-router-cron", {
        accountId: cf.accountId,
        scriptName: script.scriptName,
        schedules: [{ cron: SHARE_CRON }],
      });
    }
  }

  return {
    imagesRepository: pulumi.interpolate`${region}-docker.pkg.dev/${project}/${images.name}`,
    imagePublisherServiceAccount: publisher.email,
    imagesWorkloadIdentityProvider: imagesProvider.name,
    previews: pulumi.all(products.map((x) => x.outputs)),
    previewProjectNumbers: pulumi.all(products.map((x) => x.projectNumber)),
    previewSharesKvNamespaceId: edge?.sharing?.kvNamespaceId,
    ghostAppAccessAud: edge?.ghostAppAud,
  };

  function createEdge(c: pulumi.Output<CloudflareConfig>) {
    // Proxied wildcard with no real origin: the Worker route answers every request.
    new cloudflare.DnsRecord("preview-wildcard", {
      zoneId: c.zoneId,
      name: pulumi.interpolate`*.${c.zone}`,
      type: "AAAA",
      content: "100::",
      proxied: true,
      ttl: 1,
      comment: "globalhost previews: answered by the preview-router Worker (Pulumi infra/factory)",
    });
    // The static ship confirmation page (ADR-0025 §4, ship-page/) on GitHub Pages. DNS only, never proxied: the
    // preview Worker route and the previews' Access application must not see it, and GitHub issues its certificate.
    // Keep this record only while the factory repo's Pages custom domain is ship.<zone> (delete the record first when
    // retiring the page), and create no records under ship.: either would let another site claim the passkey's RP ID.
    new cloudflare.DnsRecord("ship-page", {
      zoneId: c.zoneId,
      name: pulumi.interpolate`ship.${c.zone}`,
      type: "CNAME",
      content: SHIP_PAGE_PAGES_HOST,
      proxied: false,
      ttl: 300,
      comment: "globalhost ship confirmation page on GitHub Pages (Pulumi infra/factory, ADR-0025 §4)",
    });
    const ownerPolicy = new cloudflare.ZeroTrustAccessPolicy("preview-owner", {
      accountId: c.accountId,
      name: "globalhost previews: owner",
      decision: "allow",
      includes: c.ownerEmails.apply((emails) => emails.map((email) => ({ email: { email } }))),
      sessionDuration: "24h",
    });
    const token = new cloudflare.ZeroTrustAccessServiceToken("preview-ci", {
      accountId: c.accountId,
      name: "globalhost preview CI (screenshots)",
      duration: "8760h",
    });
    const tokenPolicy = new cloudflare.ZeroTrustAccessPolicy("preview-ci", {
      accountId: c.accountId,
      name: "globalhost previews: CI service token",
      decision: "non_identity",
      includes: [{ serviceToken: { tokenId: token.id } }],
    });
    // One application and one CI token for every preview host. With a second product, a product's screenshot
    // token would open the other's previews too: give each product its own application and token then. The
    // app.globalhost.ai PWA gets its own application (a different AUD) so a preview's JWT can't be replayed there
    // (`ghostApp`, src/ghost-app.ts), and its Worker's more specific route takes the host from this Worker.
    const app = new cloudflare.ZeroTrustAccessApplication("previews", {
      accountId: c.accountId,
      name: "globalhost previews",
      type: "self_hosted",
      domain: pulumi.interpolate`*.${c.zone}`,
      sessionDuration: "24h",
      appLauncherVisible: false,
      policies: [
        { id: ownerPolicy.id, precedence: 1 },
        { id: tokenPolicy.id, precedence: 2 },
      ],
    });
    // The MCP server (ADR-0021, packages/mcp) is a Worker custom domain on this zone, so the wildcard application above
    // would put an Access login in front of it, which Claude's servers can't pass. It authenticates every caller itself
    // (allowlisted OAuth clients, the owner's GitHub account and passkey), so a more specific application bypasses Access
    // for that one host. Bypass skips identity only; requests still reach the Worker's own checks.
    const mcpBypass = new cloudflare.ZeroTrustAccessPolicy("mcp-bypass", {
      accountId: c.accountId,
      name: "globalhost MCP server: bypass (authenticates callers itself)",
      decision: "bypass",
      includes: [{ everyone: {} }],
    });
    new cloudflare.ZeroTrustAccessApplication("mcp", {
      accountId: c.accountId,
      name: "globalhost MCP server (own auth)",
      type: "self_hosted",
      domain: pulumi.interpolate`mcp.${c.zone}`,
      appLauncherVisible: false,
      policies: [{ id: mcpBypass.id, precedence: 1 }],
    });
    // Guests (ADR-0026 §2): `<product>-<part>-pr-<n>-share` hosts get their own application, so a guest's JWT carries
    // its own AUD and never the owner application's. Stage 1 is the precedence gate only: the policy admits the owner
    // alone, so nobody else can sign in (no strangers, no seats) until stage 2's External Evaluation
    // replaces it, and the router still refuses every -share host. The one-time PIN is the only login method here;
    // the account's existing one is named in config (Cloudflare allows one per account), and the owner application keeps its own.
    // With previewSharing `on` (ADR-0026 stage 2) the gate admits anyone the router's External Evaluation says has a
    // valid share: the login call passes only for an email with some valid share, the host call only for that host's.
    // The router and guard check every request again. `off` and `router` keep stage 1's owner-only policy, unchanged:
    // `router` deploys the evaluator first, so the policy never names one that isn't answering yet.
    const sharing = config.previewSharing !== "off" ? createSharing(c) : undefined;
    const guestGate = new cloudflare.ZeroTrustAccessPolicy(
      "preview-guests-gate",
      sharing && config.previewSharing === "on"
        ? {
            accountId: c.accountId,
            name: "globalhost previews: guests (External Evaluation)",
            decision: "allow",
            includes: [{ everyone: {} }],
            requires: [{ externalEvaluation: { evaluateUrl: sharing.evaluateUrl, keysUrl: sharing.keysUrl } }],
            sessionDuration: "24h",
          }
        : {
            accountId: c.accountId,
            name: "globalhost previews: guests (stage 1, owner only)",
            decision: "allow",
            includes: c.ownerEmails.apply((emails) => emails.map((email) => ({ email: { email } }))),
            // Explicitly empty: the stage-1 probe's External Evaluation rule is cleared, not left behind (omitted lists can persist).
            requires: [],
            sessionDuration: "24h",
          },
    );
    const guestApp = new cloudflare.ZeroTrustAccessApplication("preview-guests", {
      accountId: c.accountId,
      name: "globalhost previews: guests (ADR-0026)",
      type: "self_hosted",
      domain: pulumi.interpolate`*-share.${c.zone}`,
      sessionDuration: "24h",
      appLauncherVisible: false,
      allowedIdps: [c.otpIdentityProviderId],
      autoRedirectToIdentity: true,
      policies: [{ id: guestGate.id, precedence: 1 }],
    });
    // The G.Host app (ADR-0030): its own application and AUD for app.<zone>, as the note above the previews' one asks.
    const ghostApp = config.ghostApp === "on" ? createGhostAppAccess(c) : undefined;
    // The public landing page (packages/site): www.<zone> bypasses Access so its Worker can redirect it to the apex.
    if (config.site === "on") createSiteAccess(c);
    return {
      sharing,
      ghostAppAud: ghostApp?.aud,
      aud: app.aud,
      guestAud: guestApp.aud,
      teamDomain: c.teamDomain,
      tokenClientId: token.clientId,
      tokenClientSecret: token.clientSecret,
    };
  }

  /**
   * The guest path's edge pieces (ADR-0026 decisions 2, 4, 7, 9): the hop and evaluator keys, the share records' KV
   * namespace, and an Access bypass for the evaluator host so Access's own call to it isn't challenged.
   */
  function createSharing(c: pulumi.Output<CloudflareConfig>): Sharing {
    // Ed25519 hop key: the router signs each guest request's hop with the private half, the guard checks the public.
    const hop = new tls.PrivateKey("share-hop-key", { algorithm: "ED25519" });
    // RS256 key the evaluator signs its answers with; Access fetches the public half from https://share-eval.<zone>/keys.
    const evalKey = new tls.PrivateKey("share-eval-key", { algorithm: "RSA", rsaBits: 2048 });
    const kv = new cloudflare.WorkersKvNamespace("preview-shares", { accountId: c.accountId, title: SHARES_KV_TITLE });
    // share-eval.<zone> already reaches the router (its `*.<zone>/*` route over the proxied wildcard record), but sits
    // under the owner application's `*.<zone>`. Bypass skips identity only: the router verifies Access's signed call.
    const bypass = new cloudflare.ZeroTrustAccessPolicy("share-eval-bypass", {
      accountId: c.accountId,
      name: "globalhost share evaluator: bypass (verifies Access's signed calls itself)",
      decision: "bypass",
      includes: [{ everyone: {} }],
    });
    const bypassApp = new cloudflare.ZeroTrustAccessApplication("share-eval", {
      accountId: c.accountId,
      name: "globalhost share evaluator (ADR-0026, own auth)",
      type: "self_hosted",
      domain: pulumi.interpolate`${SHARE_EVAL_LABEL}.${c.zone}`,
      appLauncherVisible: false,
      policies: [{ id: bypass.id, precedence: 1 }],
    });
    // The policy names the evaluator only once its bypass and the KV namespace exist. It can't also wait for the router
    // script: the script needs the guest application's AUD, and that application needs this policy (a cycle). Hence
    // the two-step flag: `router` deploys the script with EVAL_SIGNING_KEY before `on` points the policy at it.
    const host = pulumi.all([bypassApp.id, kv.id, c.zone]).apply(([, , zone]) => `${SHARE_EVAL_LABEL}.${zone}`);
    return {
      kvNamespaceId: kv.id,
      hopPrivateKey: pulumi.secret(hop.privateKeyPemPkcs8.apply(hopKeyForRouter)),
      hopPublicKeyPem: hop.publicKeyPem,
      evalPrivateJwk: pulumi.secret(evalKey.privateKeyPem.apply(evalKeyForRouter)),
      evaluateUrl: pulumi.interpolate`https://${host}/`,
      keysUrl: pulumi.interpolate`https://${host}/keys`,
    };
  }

  function createProductPreview(p: PreviewProduct) {
    const dev = p.devProject;
    const devNumber = gcp.organizations.getProjectOutput({ projectId: dev }).number;
    const n = (s: string) => `${p.product}-${s}`;

    const apis = PREVIEW_DEV_APIS.map(
      (service) => new gcp.projects.Service(n(`api-${service.split(".")[0]}`), { project: dev, service, disableOnDestroy: false }),
    );
    const afterDevApis: pulumi.CustomResourceOptions = { dependsOn: apis };

    const repo = new gcp.artifactregistry.Repository(
      n("preview-images"),
      {
        project: dev,
        location: region,
        repositoryId: "previews",
        format: "DOCKER",
        description: "Preview app images. Untagged after 1 day and anything after 30 days is deleted.",
        cleanupPolicyDryRun: false,
        cleanupPolicies: [
          { id: "untagged-1d", action: "DELETE", condition: { tagState: "UNTAGGED", olderThan: "86400s" } },
          { id: "older-than-30d", action: "DELETE", condition: { tagState: "ANY", olderThan: "2592000s" } },
        ],
        labels,
      },
      afterDevApis,
    );

    // Identities. The deployer is what the PR workflow becomes; the runtime is what preview code runs as.
    const deployer = new gcp.serviceaccount.Account(
      n("preview-deployer"),
      {
        project: dev,
        accountId: "preview-deployer",
        displayName: `${p.repo.name} preview workflow`,
        description: "Pushes preview images, deploys tagged revisions, registers preview hosts in Firebase Auth (dev only).",
      },
      afterDevApis,
    );
    const deployerMember = pulumi.interpolate`serviceAccount:${deployer.email}`;
    const runtime = new gcp.serviceaccount.Account(
      n("preview-runtime"),
      {
        project: dev,
        accountId: "preview-runtime",
        displayName: `${p.product} preview runtime`,
        description: "What preview app code runs as: dev Firestore only.",
      },
      afterDevApis,
    );
    const runtimeMember = pulumi.interpolate`serviceAccount:${runtime.email}`;
    // A separate identity for the screenshot job: it runs a browser on PR code, so it holds only the Access
    // token and write access to the screenshot bucket, never deploy rights.
    const screenshotter = new gcp.serviceaccount.Account(
      n("preview-screenshots"),
      {
        project: dev,
        accountId: "preview-screenshots",
        displayName: `${p.repo.name} preview screenshots`,
        description: "Reads the Access CI token and writes screenshots. Nothing else.",
      },
      afterDevApis,
    );
    const screenshotterMember = pulumi.interpolate`serviceAccount:${screenshotter.email}`;

    const provider = new gcp.iam.WorkloadIdentityPoolProvider(
      n("preview-provider"),
      {
        project,
        workloadIdentityPoolId: pool.workloadIdentityPoolId,
        workloadIdentityPoolProviderId: previewProviderId(p),
        displayName: `${p.product} previews`,
        description: `${p.repo.name} ${PREVIEW_WORKFLOW} on ${p.repo.defaultBranch} only -> ${dev} preview identities`,
        oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.repository_id": "assertion.repository_id",
          "attribute.actor_id": "assertion.actor_id",
          // Repo and job environment: the deploy job and the screenshot job get different identities.
          "attribute.preview": "assertion.repository_id + '@' + assertion.environment",
        },
        attributeCondition: previewProviderCondition(config, p),
      },
      afterApis,
    );
    for (const [sa, env] of [
      [deployer, DEPLOY_ENVIRONMENT],
      [screenshotter, SCREENSHOT_ENVIRONMENT],
    ] as const) {
      new gcp.serviceaccount.IAMMember(n(`${env}-wif`), {
        serviceAccountId: sa.name,
        role: "roles/iam.workloadIdentityUser",
        member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.preview/${p.repo.id}@${env}`,
      });
    }

    new gcp.artifactregistry.RepositoryIamMember(n("deployer-push"), {
      project: dev,
      location: region,
      repository: repo.name,
      role: "roles/artifactregistry.writer",
      member: deployerMember,
    });
    new gcp.serviceaccount.IAMMember(n("deployer-acts-as-runtime"), {
      serviceAccountId: runtime.name,
      role: "roles/iam.serviceAccountUser",
      member: deployerMember,
    });
    // Cloud Run checks actAs on the runtime identity for any service update, even a traffic-only one (ADR-0020).
    new gcp.serviceaccount.IAMMember(n("cleanup-acts-as-runtime"), {
      serviceAccountId: runtime.name,
      role: "roles/iam.serviceAccountUser",
      member: cleanupMember,
    });
    // Firebase Auth authorized domains don't take wildcards; the workflow adds and removes each preview host. A
    // custom role, because firebaseauth.admin would also let it read and export every dev user.
    const authDomainsRole = new gcp.projects.IAMCustomRole(
      n("auth-domains-role"),
      {
        project: dev,
        roleId: "globalhostPreviewAuthDomains",
        title: "globalhost preview: authorized domains",
        description: "Read and update the Identity Platform config (authorized domains) only.",
        permissions: ["firebaseauth.configs.get", "firebaseauth.configs.update"],
      },
      afterDevApis,
    );
    new gcp.projects.IAMMember(n("deployer-auth-domains"), { project: dev, role: authDomainsRole.name, member: deployerMember });
    const cleanupDomainsRole = new gcp.projects.IAMCustomRole(
      n("cleanup-domains-role"),
      {
        project: dev,
        roleId: "globalhostCleanupAuthDomains",
        title: "globalhost cleanup: authorized domains",
        description: "Read and update the Identity Platform config (authorized domains), billed to this project.",
        permissions: [...CLEANUP_DOMAIN_PERMISSIONS],
      },
      afterDevApis,
    );
    new gcp.projects.IAMMember(n("cleanup-auth-domains"), { project: dev, role: cleanupDomainsRole.name, member: cleanupMember });
    const cleanupTagsRole = new gcp.projects.IAMCustomRole(
      n("cleanup-tags-role"),
      {
        project: dev,
        roleId: "globalhostCleanupPreviewTags",
        title: "globalhost cleanup: preview tags",
        description: "Read a preview service and change its traffic; granted on the service, not the project.",
        permissions: [...CLEANUP_TAG_PERMISSIONS],
      },
      afterDevApis,
    );
    new gcp.projects.IAMMember(n("runtime-firestore"), { project: dev, role: "roles/datastore.user", member: runtimeMember });
    // Opt-in: the default Storage bucket, its rules, and the runtime reading objects in that bucket only.
    createDevStorage({ p, runtime });

    // Deploying a revision also checks that the deployer can read every image in it, the guard included.
    new gcp.artifactregistry.RepositoryIamMember(n("deployer-guard-read"), {
      project,
      location: region,
      repository: images.name,
      role: "roles/artifactregistry.reader",
      member: deployerMember,
    });
    // Cloud Run in the dev project pulls the factory's access-guard image.
    new gcp.artifactregistry.RepositoryIamMember(
      n("guard-pull"),
      {
        project,
        location: region,
        repository: images.name,
        role: "roles/artifactregistry.reader",
        member: pulumi.interpolate`serviceAccount:service-${devNumber}@serverless-robot-prod.iam.gserviceaccount.com`,
      },
      afterDevApis,
    );

    // Screenshots: public so PR comments can show them (dev seed data only), deleted after 30 days.
    const shots = new gcp.storage.Bucket(
      n("preview-screenshots"),
      {
        name: screenshotBucketName(p),
        project: dev,
        location: region,
        uniformBucketLevelAccess: true,
        publicAccessPrevention: "inherited",
        lifecycleRules: [{ action: { type: "Delete" }, condition: { age: 30 } }],
        softDeletePolicy: { retentionDurationSeconds: 0 },
        labels,
      },
      afterDevApis,
    );
    // Read objects by URL, but not list the bucket.
    new gcp.storage.BucketIAMMember(n("screenshots-public"), { bucket: shots.name, role: "roles/storage.legacyObjectReader", member: "allUsers" });
    new gcp.storage.BucketIAMMember(n("screenshots-writer"), { bucket: shots.name, role: "roles/storage.objectCreator", member: screenshotterMember });

    // The CI service token, readable by the screenshot identity only (screenshots go through Access like the owner).
    if (edge) {
      for (const [id, value] of [
        ["preview-access-client-id", edge.tokenClientId],
        ["preview-access-client-secret", edge.tokenClientSecret],
      ] as const) {
        const secret = new gcp.secretmanager.Secret(
          n(id),
          { project: dev, secretId: id, replication: { auto: {} }, labels },
          afterDevApis,
        );
        new gcp.secretmanager.SecretVersion(n(`${id}-v`), { secret: secret.id, secretData: pulumi.secret(value) });
        new gcp.secretmanager.SecretIamPolicy(n(`${id}-policy`), {
          project: dev,
          secretId: secret.secretId,
          policyData: pulumi.jsonStringify({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [screenshotterMember] }] }),
        });
      }
    }

    // One service per hosted part. Each PR deploys a tagged, no-traffic revision that replaces only the `app`
    // container; the guard comes from here. Created once the guard image and the edge (its AUD) exist.
    const serviceHosts: Record<string, pulumi.Output<string>> = {};
    if (edge && config.accessGuardImage) {
      for (const part of p.parts) {
        const name = previewServiceName(p, part);
        const guardEnvs = [
          { name: "UPSTREAM_PORT", value: String(APP_PORT) },
          { name: "ACCESS_TEAM_DOMAIN", value: edge.teamDomain },
          { name: "ACCESS_AUD", value: edge.aud },
          { name: "HEALTH_PATH", value: GUARD_HEALTH_PATH },
          // The guest path (ADR-0026 §6): both or neither. Never in ACCESS_AUD, which stays the owner's.
          ...(edge.sharing
            ? [
                { name: "GUEST_ACCESS_AUD", value: edge.guestAud },
                { name: "SHARE_HOP_PUBLIC_KEY", value: edge.sharing.hopPublicKeyPem },
              ]
            : []),
        ];
        // The template as Pulumi owns it, placeholder app included; the workflow replaces the app's image, command, args and envs per tagged revision.
        const template = {
          serviceAccount: runtime.email,
          scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
          maxInstanceRequestConcurrency: 40,
          timeout: "60s",
          containers: [
            {
              name: "guard",
              image: config.accessGuardImage,
              ports: { containerPort: GUARD_PORT },
              envs: guardEnvs,
              resources: { limits: { cpu: "1", memory: "256Mi" }, cpuIdle: true },
              startupProbe: { httpGet: { path: GUARD_HEALTH_PATH, port: GUARD_PORT } },
            },
            {
              name: "app",
              image: PLACEHOLDER_APP_IMAGE,
              args: PLACEHOLDER_APP_ARGS,
              // The guard starts first and holds 8080, so PR code can never take the ingress port.
              dependsOns: ["guard"],
              resources: { limits: { cpu: "1", memory: "1Gi" }, cpuIdle: true },
              startupProbe: { tcpSocket: { port: APP_PORT }, periodSeconds: 2, failureThreshold: 60 },
            },
          ],
        };
        // An explicit revision name for Pulumi's own template changes, hashed from everything above. Pulumi used to
        // re-send the name it last recorded, which Cloud Run refuses once it exists ("conflicting revision name").
        // This one changes whenever the Pulumi-owned template does and never otherwise, and can't collide with the
        // preview workflow's revisions, which gcloud names `<service>-<number>-<random>`.
        const revision = pulumi.output(template).apply((t) => previewRevisionName(name, t));
        const service = new gcp.cloudrunv2.Service(
          n(`${part}-preview`),
          {
            project: dev,
            location: region,
            name,
            ingress: "INGRESS_TRAFFIC_ALL",
            deletionProtection: false,
            labels,
            template: { revision, ...template },
          },
          {
            ...afterDevApis,
            // Pulumi's template carries the placeholder app; the preview workflow replaces the app's image, command and args
            // on each tagged revision it deploys, without touching this template's record in Pulumi. Ignoring those
            // fields made Pulumi re-send whatever it last recorded, which can be a PR image the registry has since
            // deleted ("Image ... not found"). Traffic and tags stay workflow-owned (see the README on preview tags).
            ignoreChanges: [
              "template.labels",
              "template.annotations",
              "traffics",
              "client",
              "clientVersion",
            ],
          },
        );
        // Anyone may reach the service; the guard rejects every request without a valid Access JWT.
        new gcp.cloudrunv2.ServiceIamMember(n(`${part}-public`), {
          project: dev,
          location: region,
          name: service.name,
          role: "roles/run.invoker",
          member: "allUsers",
        });
        new gcp.cloudrunv2.ServiceIamMember(n(`${part}-deployer`), {
          project: dev,
          location: region,
          name: service.name,
          role: "roles/run.developer",
          member: deployerMember,
        });
        new gcp.cloudrunv2.ServiceIamMember(n(`${part}-cleanup`), {
          project: dev,
          location: region,
          name: service.name,
          role: cleanupTagsRole.name,
          member: cleanupMember,
        });
        serviceHosts[`${p.product}-${part}`] = pulumi.output(devNumber).apply((num) => serviceBaseHost(name, num, region));
      }
    }

    return {
      projectNumber: devNumber,
      serviceHosts: pulumi.all(serviceHosts),
      outputs: pulumi.output({
        product: p.product,
        devProject: dev,
        workloadIdentityProvider: provider.name,
        deployerServiceAccount: deployer.email,
        screenshotServiceAccount: screenshotter.email,
        runtimeServiceAccount: runtime.email,
        imageRepository: pulumi.interpolate`${region}-docker.pkg.dev/${dev}/${repo.name}`,
        screenshotBucket: shots.name,
        services: pulumi.all(serviceHosts),
      }),
    };
  }
}
