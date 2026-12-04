// The app's screens, addressed by the URL fragment: #/inbox, #/item/<owner>/<repo>/<n>, #/actions/<owner>/<repo>/<n>,
// #/notifications (push notifications on this device, ADR-0031) and #/chat (G.Host chat, ADR-0024). Anything else is the inbox. Repo and number use the MCP server's own patterns, so a crafted fragment can't put
// anything else into a tool call.

export type Route = { screen: "inbox" } | { screen: "notifications" } | { screen: "chat" } | { screen: "item" | "actions"; repo: string; number: number };

const OWNER = "[A-Za-z0-9-]{1,39}";
const NAME = "[A-Za-z0-9._-]{1,100}";
const ROUTE = new RegExp(`^#/(item|actions)/(${OWNER})/(${NAME})/([1-9][0-9]{0,9})$`);

/** Whether `name` is a repository name the MCP server accepts (no leading dot, no `..`). */
const okName = (name: string) => !name.startsWith(".") && !name.includes("..");

export function parseRoute(hash: string): Route {
  if (hash === "#/notifications") return { screen: "notifications" };
  if (hash === "#/chat" || hash.startsWith("#/chat?")) return { screen: "chat" };
  const m = ROUTE.exec(hash);
  if (!m || !okName(m[3]!)) return { screen: "inbox" };
  return { screen: m[1] as "item" | "actions", repo: `${m[2]}/${m[3]}`, number: Number(m[4]) };
}

export function routeHash(r: Route): string {
  if (r.screen === "inbox" || r.screen === "notifications" || r.screen === "chat") return `#/${r.screen}`;
  return `#/${r.screen}/${r.repo}/${r.number}`;
}

/** The first line of `item`'s text says what it is: `owner/repo#n: pull request, open`. */
export function itemKind(text: string): "pull request" | "issue" | null {
  const m = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}: (pull request|issue), /.exec(text);
  return m ? (m[1] as "pull request" | "issue") : null;
}
