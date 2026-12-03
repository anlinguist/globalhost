// The template's starting app: one page and a health check, no dependencies. The first build replaces it with the
// stack the product's spec asks for.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>New product</title>
  </head>
  <body>
    <main>
      <h1>New product</h1>
      <p>Started from the globalhost web-app template. The first factory build replaces this page.</p>
    </main>
  </body>
</html>
`;

const HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export function handler(req, res) {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...HEADERS, allow: "GET, HEAD" }).end();
    return;
  }
  if (path === "/") {
    res.writeHead(200, { ...HEADERS, "content-type": "text/html; charset=utf-8" }).end(req.method === "HEAD" ? undefined : PAGE);
    return;
  }
  if (path === "/healthz") {
    res.writeHead(200, { ...HEADERS, "content-type": "text/plain; charset=utf-8" }).end("ok\n");
    return;
  }
  res.writeHead(404, { ...HEADERS, "content-type": "text/plain; charset=utf-8" }).end("not found\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  createServer(handler).listen(port, () => console.log(JSON.stringify({ event: "listening", port })));
}
