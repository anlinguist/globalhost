// The app's routes, addressed by the URL fragment. Chat is the home screen; the rest open over it as sheets:
// #/chat (nothing over the chat), #/inbox, #/item/<owner>/<repo>/<n> (and the older #/actions/…), #/details/<owner>/<repo>/<n> (an
// item's Details sheet; #/item/… opens the item's briefing in the chat), #/chats (saved
// conversations) and #/notifications (Settings: the connection and push notifications, ADR-0031). Anything else is the
// chat. Repo and number use the MCP server's own patterns, so a crafted fragment can't put anything else into a tool call.

export type Route = { screen: "chat" } | { screen: "inbox" } | { screen: "notifications" } | { screen: "chats" } | { screen: "item" | "actions" | "details"; repo: string; number: number };

const OWNER = "[A-Za-z0-9-]{1,39}";
const NAME = "[A-Za-z0-9._-]{1,100}";
const ROUTE = new RegExp(`^#/(item|actions|details)/(${OWNER})/(${NAME})/([1-9][0-9]{0,9})$`);

/** Whether `name` is a repository name the MCP server accepts (no leading dot, no `..`). */
const okName = (name: string) => !name.startsWith(".") && !name.includes("..");

export function parseRoute(hash: string): Route {
  if (hash === "#/inbox") return { screen: "inbox" };
  if (hash === "#/notifications" || hash === "#/settings") return { screen: "notifications" };
  if (hash === "#/chats") return { screen: "chats" };
  const m = ROUTE.exec(hash);
  if (!m || !okName(m[3]!)) return { screen: "chat" };
  return { screen: m[1] as "item" | "actions" | "details", repo: `${m[2]}/${m[3]}`, number: Number(m[4]) };
}

export function routeHash(r: Route): string {
  if (r.screen === "item" || r.screen === "actions" || r.screen === "details") return `#/${r.screen}/${r.repo}/${r.number}`;
  return `#/${r.screen}`;
}

/** The first line of `item`'s text says what it is: `owner/repo#n: pull request, open`. */
export function itemKind(text: string): "pull request" | "issue" | null {
  const m = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}: (pull request|issue), /.exec(text);
  return m ? (m[1] as "pull request" | "issue") : null;
}
