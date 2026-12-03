export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The signed-in user, or a 401. The gateway sets `req.user` from a verified session cookie. */
export function requireUser(req) {
  if (!req.user || !Number.isInteger(req.user.id)) throw new HttpError(401, "sign in required");
  return req.user;
}
