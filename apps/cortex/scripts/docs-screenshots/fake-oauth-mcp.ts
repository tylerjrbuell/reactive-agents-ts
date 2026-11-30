/**
 * A loopback MCP endpoint that wants an OAuth sign-in, for the Tools Lab sign-in shot. Every request to
 * `/mcp` answers 401 with a `WWW-Authenticate: Bearer` challenge, the way a real OAuth-protected MCP server
 * refuses a client with no login; every other path answers 404, so no sign-in can start and nothing leaves
 * the machine. Started by `demo-server.ts` on `DEMO_OAUTH_PORT` (default 4402).
 */
import { createServer } from "node:http";

/** Port of the stub (fixed, so the endpoint shown in the shot is the same on every run). */
export const DEMO_OAUTH_PORT = Number(process.env.DEMO_OAUTH_PORT ?? "4402");

/** The stub's MCP endpoint, as seeded by `seed-http.ts`. */
export const demoOAuthEndpoint = (port: number = DEMO_OAUTH_PORT): string => `http://127.0.0.1:${port}/mcp`;

/** Start the stub on 127.0.0.1 and resolve once it listens. */
export function startFakeOAuthMcp(port: number = DEMO_OAUTH_PORT): Promise<void> {
  const server = createServer((req, res) => {
    req.resume();
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path !== "/mcp") {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res
      .writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
      })
      .end(JSON.stringify({ error: "invalid_token", error_description: "Sign in to use this server." }));
  });
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
}
