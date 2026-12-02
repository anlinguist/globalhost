// The server's own HTML pages: consent, passkey setup, sign-in results and errors. Every dynamic value is
// HTML-escaped; data for scripts goes in a JSON script element; a per-response nonce CSP allows only our script.
import { escapeHtml, jsonForScript, randomToken } from "./util.js";

const STYLE = `
:root{color-scheme:light dark;--bg:#fafafa;--fg:#111;--muted:#555;--warn-bg:#fff4d6;--warn-fg:#5a4200;--accent:#1f5fd6}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--muted:#aaa;--warn-bg:#3a2f00;--warn-fg:#ffe7a3;--accent:#7aa7ff}}
body{font:16px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg);margin:0;padding:24px 16px}
main{max-width:34rem;margin:0 auto}
h1{font-size:1.4rem}
.warn{background:var(--warn-bg);color:var(--warn-fg);padding:12px 14px;border-radius:8px;font-weight:600}
.muted{color:var(--muted)}
button,input{font:inherit;padding:10px 14px;border-radius:8px}
button{border:0;background:var(--accent);color:#fff;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border:1px solid var(--muted)}
code{overflow-wrap:anywhere}
.untrusted{margin:0;padding:10px 12px;border-left:4px solid var(--muted);white-space:pre-wrap}
#msg{min-height:1.5em}
`;

/** Shared browser code: base64url helpers and a POST that follows a returned redirect. */
const CLIENT_LIB = `
const b2u=(b)=>{const a=new Uint8Array(b);let s="";for(const x of a)s+=String.fromCharCode(x);return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")};
const u2b=(s)=>{s=s.replace(/-/g,"+").replace(/_/g,"/");while(s.length%4)s+="=";const r=atob(s),a=new Uint8Array(r.length);for(let i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a.buffer};
const data=JSON.parse(document.getElementById("data").textContent);
const msg=(t)=>{document.getElementById("msg").textContent=t};
async function post(path,body){const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),credentials:"same-origin"});const j=await r.json().catch(()=>({}));if(j.redirect){location.assign(j.redirect);return}msg(j.message||("Refused ("+r.status+")"))}
`;

const CONSENT_SCRIPT = `${CLIENT_LIB}
document.getElementById("approve").addEventListener("click",async()=>{
  msg("Waiting for your passkey…");
  try{
    const o=data.options;
    const cred=await navigator.credentials.get({publicKey:{challenge:u2b(o.challenge),rpId:o.rpId,timeout:o.timeout,userVerification:"required",
      allowCredentials:o.allowCredentials.map(c=>({type:"public-key",id:u2b(c.id),transports:c.transports}))}});
    const r=cred.response;
    await post("/consent",{flow:data.flow,response:{id:cred.id,rawId:b2u(cred.rawId),type:cred.type,clientExtensionResults:{},
      authenticatorAttachment:cred.authenticatorAttachment||undefined,
      response:{clientDataJSON:b2u(r.clientDataJSON),authenticatorData:b2u(r.authenticatorData),signature:b2u(r.signature),userHandle:r.userHandle?b2u(r.userHandle):undefined}}});
  }catch(e){msg("Passkey check didn't complete: "+e.name)}
});
document.getElementById("deny").addEventListener("click",()=>post("/consent",{flow:data.flow,deny:true}));
`;

const REGISTER_SCRIPT = `${CLIENT_LIB}
document.getElementById("register").addEventListener("click",async()=>{
  msg("Waiting for your passkey…");
  try{
    const o=data.options;
    const cred=await navigator.credentials.create({publicKey:{challenge:u2b(o.challenge),rp:o.rp,
      user:{id:u2b(o.user.id),name:o.user.name,displayName:o.user.displayName},pubKeyCredParams:o.pubKeyCredParams,timeout:o.timeout,
      attestation:o.attestation,authenticatorSelection:o.authenticatorSelection,excludeCredentials:[]}});
    const r=cred.response;
    await post("/setup/finish",{flow:data.flow,response:{id:cred.id,rawId:b2u(cred.rawId),type:cred.type,clientExtensionResults:{},
      response:{clientDataJSON:b2u(r.clientDataJSON),attestationObject:b2u(r.attestationObject),transports:r.getTransports?r.getTransports():[]}}});
  }catch(e){msg("Passkey registration didn't complete: "+e.name)}
});
`;

export interface Page {
  title: string;
  body: string;
  script?: string;
  data?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

export function page(p: Page): Response {
  const nonce = randomToken(16);
  const data = p.data === undefined ? "" : `<script id="data" type="application/json">${jsonForScript(p.data)}</script>`;
  const script = p.script ? `<script nonce="${nonce}">${p.script}</script>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(p.title)}</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main>${p.body}</main>${data}${script}</body></html>`;
  return new Response(html, {
    status: p.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...p.headers,
    },
  });
}

export function errorPage(title: string, detail: string, status = 400): Response {
  return page({ title, status, body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>` });
}

export function consentPage(opts: { flow: string; clientName: string; redirectHost: string; loopback: boolean; options: unknown }): Response {
  const loopbackWarning = opts.loopback
    ? `<p class="warn">This client receives the grant on your own computer (${escapeHtml(opts.redirectHost)}). Any program on that computer could claim it.</p>`
    : "";
  return page({
    title: "Connect to globalhost",
    data: { flow: opts.flow, options: opts.options },
    script: CONSENT_SCRIPT,
    body: `<h1>Connect ${escapeHtml(opts.clientName)} to globalhost</h1>
<p class="warn">Continue only if you just pressed Connect yourself. If someone sent you this link, close this page.</p>
<p><strong>${escapeHtml(opts.clientName)}</strong> will get read access to your factory: products, inbox, issues and PRs, run status.
The grant is sent to <code>${escapeHtml(opts.redirectHost)}</code>.</p>
${loopbackWarning}
<p class="muted">A new grant for this client revokes its previous one. Grants are listed by the <code>status</code> tool.</p>
<p><button id="approve">Approve with passkey</button> <button id="deny" class="secondary">Deny</button></p>
<p id="msg" role="status"></p>`,
  });
}

const SHIP_SCRIPT = `${CLIENT_LIB}
document.getElementById("confirm").addEventListener("click",async()=>{
  msg("Waiting for your passkey…");
  try{
    const o=data.options;
    const cred=await navigator.credentials.get({publicKey:{challenge:u2b(o.challenge),rpId:o.rpId,timeout:o.timeout,userVerification:"required",
      allowCredentials:o.allowCredentials.map(c=>({type:"public-key",id:u2b(c.id),transports:c.transports}))}});
    const r=cred.response;
    const resp=await fetch("/ship/confirm",{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",body:JSON.stringify({confirmation:data.confirmation,response:{id:cred.id,rawId:b2u(cred.rawId),type:cred.type,clientExtensionResults:{},
      authenticatorAttachment:cred.authenticatorAttachment||undefined,
      response:{clientDataJSON:b2u(r.clientDataJSON),authenticatorData:b2u(r.authenticatorData),signature:b2u(r.signature),userHandle:r.userHandle?b2u(r.userHandle):undefined}}})});
    const j=await resp.json().catch(()=>({}));
    msg(j.message||("Refused ("+resp.status+")"));
    if(j.done)document.getElementById("confirm").remove();
  }catch(e){msg("Passkey check didn't complete: "+e.name)}
});
`;

export interface ShipPageView {
  repo: string;
  pr: number;
  sha: string;
  /** Untrusted (the factory bot wrote it); already stripped of control and bidi characters. Escaped here. */
  title: string;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  verdict: "pass" | "changes";
  checksPassed: number;
  previews: string[];
}

/**
 * The ship confirmation (P25-04). Everything shown is escaped; the PR title is boxed and labelled as text the owner
 * didn't write, never used in the page title or a link. The repo, numbers, SHA and preview hosts passed strict patterns.
 */
export function shipConfirmPage(opts: { confirmation: string; view: ShipPageView; options: unknown }): Response {
  const v = opts.view;
  const n = (x: number | null) => (x === null ? "?" : String(x));
  const previews = v.previews.length ? v.previews.map((p) => `<code>${escapeHtml(p)}</code>`).join(", ") : "none";
  return page({
    title: "Confirm ship",
    data: { confirmation: opts.confirmation, options: opts.options },
    script: SHIP_SCRIPT,
    body: `<h1>Ship ${escapeHtml(v.repo)}#${v.pr}?</h1>
<p class="warn">Confirm only if you just asked to ship this PR. Your passkey approves merging exactly this head; a push after this cancels it.</p>
<p>PR title (written by the factory, shown as text):</p>
<blockquote class="untrusted"><code>${escapeHtml(v.title)}</code></blockquote>
<p>Head: <code>${escapeHtml(v.sha)}</code></p>
<p>Changes: ${escapeHtml(n(v.changedFiles))} files, +${escapeHtml(n(v.additions))} −${escapeHtml(n(v.deletions))}</p>
<p>Checks: all passed (${v.checksPassed}). Factory review on this head: <strong>${v.verdict === "pass" ? "pass" : "changes requested, no escalation"}</strong></p>
<p>Preview: ${previews}</p>
<p class="muted">After you confirm, the ship action merges the PR through the globalhost-merge App once its checks pass. Nothing merges from this page directly.</p>
<p><button id="confirm">Confirm with passkey</button></p>
<p id="msg" role="status"></p>`,
  });
}

export function setupFormPage(): Response {
  return page({
    title: "Register a passkey",
    body: `<h1>Register the owner's passkey</h1>
<p>Enter the setup secret. You'll then sign in with GitHub (the owner's account only) and create a passkey for this site.</p>
<form method="post" action="/setup"><p><input type="password" name="secret" autocomplete="off" aria-label="Setup secret" required></p>
<p><button type="submit">Continue</button></p></form>`,
  });
}

export function registerPage(opts: { flow: string; login: string; options: unknown }): Response {
  return page({
    title: "Register a passkey",
    data: { flow: opts.flow, options: opts.options },
    script: REGISTER_SCRIPT,
    body: `<h1>Create the owner's passkey</h1>
<p>Signed in to GitHub as <code>${escapeHtml(opts.login)}</code>. Registration closes after this passkey.</p>
<p><button id="register">Create passkey</button></p><p id="msg" role="status"></p>`,
  });
}

export function signedInPage(until: Date): Response {
  return page({
    title: "Signed in",
    body: `<h1>Signed in</h1><p>GitHub access renewed until ${escapeHtml(until.toISOString())}. Go back to your chat and try again.</p>`,
  });
}
