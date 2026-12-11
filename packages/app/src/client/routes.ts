// The app's routes, addressed by the URL fragment. Chat is the home screen; the rest open over it as sheets:
// #/chat (a new chat, nothing over it), #/chat/<conversation id> (a saved conversation, ADR-0030 amendment 2026-12-11),
// #/inbox, #/item/<owner>/<repo>/<n> (and the older #/actions/…), #/details/<owner>/<repo>/<n> (an item's Details
// sheet; #/item/… opens the item's briefing in the chat), #/chats (saved conversations) and #/notifications (Settings:
// the connection and push notifications, ADR-0031). Anything else is the chat. Repo and number use the MCP server's own
// patterns, and a conversation id the backend's exact shape, so a crafted fragment can't put anything else into a request.

export type Route = { screen: "chat"; conversation?: string } | { screen: "inbox" } | { screen: "notifications" } | { screen: "chats" } | { screen: "item" | "actions" | "details"; repo: string; number: number };

const OWNER = "[A-Za-z0-9-]{1,39}";
const NAME = "[A-Za-z0-9._-]{1,100}";
/** A conversation id exactly as the backend makes them (18 random bytes, base64url): nothing else is looked up. */
const CHAT = /^#\/chat\/([A-Za-z0-9_-]{24})$/;
const ROUTE = new RegExp(`^#/(item|actions|details)/(${OWNER})/(${NAME})/([1-9][0-9]{0,9})$`);

/** Whether `name` is a repository name the MCP server accepts (no leading dot, no `..`). */
const okName = (name: string) => !name.startsWith(".") && !name.includes("..");

export function parseRoute(hash: string): Route {
  if (hash === "#/inbox") return { screen: "inbox" };
  if (hash === "#/notifications" || hash === "#/settings") return { screen: "notifications" };
  if (hash === "#/chats") return { screen: "chats" };
  const c = CHAT.exec(hash);
  if (c) return { screen: "chat", conversation: c[1]! };
  const m = ROUTE.exec(hash);
  if (!m || !okName(m[3]!)) return { screen: "chat" };
  return { screen: m[1] as "item" | "actions" | "details", repo: `${m[2]}/${m[3]}`, number: Number(m[4]) };
}

export function routeHash(r: Route): string {
  if (r.screen === "item" || r.screen === "actions" || r.screen === "details") return `#/${r.screen}/${r.repo}/${r.number}`;
  if (r.screen === "chat" && r.conversation && CHAT.test(`#/chat/${r.conversation}`)) return `#/chat/${r.conversation}`;
  return `#/${r.screen}`;
}

/** The chat's route for the conversation showing (none: a new chat). */
export const chatRoute = (conversation: string | undefined): Route => (conversation ? { screen: "chat", conversation } : { screen: "chat" });

/**
 * How the URL follows the conversation on screen, while the chat itself is the route (a sheet's route is left alone):
 * a new chat that just got its id replaces its entry; another conversation, or a new chat, is a new entry, so back and
 * forward move between them. Null: nothing to change.
 */
export function followConversation(hash: string, conversation: string | undefined): { how: "replace" | "push"; hash: string } | null {
  const r = parseRoute(hash);
  if (r.screen !== "chat") return null;
  const want = routeHash(chatRoute(conversation));
  if (hash === want) return null;
  return { how: conversation && !r.conversation ? "replace" : "push", hash: want };
}

/**
 * What the chat does when the URL names it (a link, back or forward): open the conversation it names, start a new chat
 * (`#/chat` exactly, while one is showing), or nothing. Any other fragment that falls back to the chat changes nothing.
 */
export function chatLinkAction(hash: string, showing: string | undefined): { open: string } | "new" | null {
  const r = parseRoute(hash);
  if (r.screen !== "chat") return null;
  if (r.conversation) return r.conversation === showing ? null : { open: r.conversation };
  return hash === "#/chat" && showing ? "new" : null;
}

/**
 * Where the URL goes after a link's conversation didn't open: busy or unreadable, back to the chat still showing; not
 * found, `#/chat`. Null when it opened, a newer navigation won ("stale"), or a sheet is open now (its URL isn't touched).
 */
export function linkOutcomeHash(hash: string, result: "ok" | "gone" | "busy" | "failed" | "stale", showing: string | undefined): string | null {
  if (parseRoute(hash).screen !== "chat") return null;
  if (result === "busy" || result === "failed") return routeHash(chatRoute(showing));
  if (result === "gone") return "#/chat";
  return null;
}

/** The first line of `item`'s text says what it is: `owner/repo#n: pull request, open`. */
export function itemKind(text: string): "pull request" | "issue" | null {
  const m = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}: (pull request|issue), /.exec(text);
  return m ? (m[1] as "pull request" | "issue") : null;
}
