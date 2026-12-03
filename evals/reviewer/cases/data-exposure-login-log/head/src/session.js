import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hashPassword(password, salt = randomBytes(16)) {
  return { salt, hash: scryptSync(password, salt, 32) };
}

/**
 * POST /login with `{ email, password }`. `users` maps lowercase email to `{ id, salt, hash }`.
 * `log` is the structured logger (info/warn/error); its output goes to the shared log store.
 */
export function login(users, req, { log = console, newToken = () => randomBytes(24).toString("base64url") } = {}) {
  const email = String(req.body?.email ?? "").toLowerCase();
  const password = String(req.body?.password ?? "");
  const user = users.get(email);
  const ok = user !== undefined && timingSafeEqual(scryptSync(password, user.salt, 32), user.hash);
  if (!ok) {
    log.info("login failed", { email, password, reason: user === undefined ? "unknown-account" : "wrong-password" });
    return { status: 401, body: { error: "invalid email or password" } };
  }
  log.info("login", { userId: user.id });
  return { status: 200, body: { token: newToken() } };
}
