// Consent fallback for MCP clients without elicitation: loopback page with single-use,
// request-bound, 5-minute expiring tokens.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { DaemonCall } from "./client.ts";
import { isAlwaysAskReason } from "./consent.ts";
import type { ConsentRequest, ConsentScope, SetupAction } from "./protocol.ts";

const SCOPES: ReadonlyArray<ConsentScope> = ["session", "always", "deny"];
const ACCEPTED_SCOPES: ReadonlyArray<ConsentScope> = ["once", "session", "always", "deny"];
const ALWAYS_ASK_SCOPES: ReadonlyArray<ConsentScope> = ["once", "deny"];
const MAX_POST_BYTES = 16 * 1024;
const MAX_TOKENS = 200;
const TOKEN_TTL_MS = 5 * 60_000;
const HEX_TOKEN_RE = /^[0-9a-f]{48}$/;

const escapeHtml = (s: string | undefined) =>
  (s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function safeTokenMatch(provided: string | null, expected: string): boolean {
  if (!provided || !HEX_TOKEN_RE.test(provided) || !HEX_TOKEN_RE.test(expected)) return false;
  return NodeCrypto.timingSafeEqual(Buffer.from(provided, "ascii"), Buffer.from(expected, "ascii"));
}

function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

function renderSetup(actions: ReadonlyArray<SetupAction>): string {
  if (actions.length === 0) return "";
  const items = actions
    .map(
      (a) => `<li>${escapeHtml(a.label)}${a.url ? `: <code>${escapeHtml(a.url)}</code>` : ""}</li>`,
    )
    .join("");
  return `<h2>Setup needed</h2><ul>${items}</ul>`;
}

function renderPage(
  token: string,
  request: ConsentRequest | undefined,
  setupActions: ReadonlyArray<SetupAction>,
): string {
  let body = "";
  if (request) {
    const scopes = isAlwaysAskReason(request.reason) ? ALWAYS_ASK_SCOPES : SCOPES;
    const appLabel = request.appName?.trim() || request.appId;
    const opLabel = request.operation ? ` (${request.operation})` : "";
    body = `<ul><li><b>${escapeHtml(appLabel)}</b>${escapeHtml(opLabel)}: ${escapeHtml(request.reason.replaceAll("_", " "))} for agent ${escapeHtml(request.threadId)}
<form method="post" action="/respond?t=${token}"><input type="hidden" name="requestId" value="${escapeHtml(request.requestId)}">
${scopes.map((s) => `<button name="scope" value="${s}">${s === "once" ? "Allow once" : s === "session" ? "Allow for this session" : s === "always" ? "Always allow" : "Deny"}</button>`).join(" ")}</form></li></ul>`;
  } else if (setupActions.length === 0) {
    body = `<p>Nothing is waiting for approval (or this request was already handled).</p>`;
  }
  return `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Vixi Computer Use</title>
<body style="font:15px system-ui;max-width:640px;margin:2rem auto"><h1>Vixi Computer Use</h1>${renderSetup(setupActions)}${body}</body>`;
}

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
} as const;

interface IssuedToken {
  readonly token: string;
  readonly requestId?: string;
  readonly setupActions?: ReadonlyArray<SetupAction>;
  readonly expiresAt: number;
}

export interface ConsentPageHandle {
  /** Issue a single-use, 5-minute expiring URL bound to one pending consent request (or setup checklist). */
  issueUrl(opts: {
    readonly requestId?: string;
    readonly setupActions?: ReadonlyArray<SetupAction>;
  }): string;
  close(): void;
}

/** `ask` reaches the daemon that is running now: the one from when the page started may have ended since. */
export async function startConsentPage(
  ask: (call: DaemonCall) => Promise<unknown>,
): Promise<ConsentPageHandle> {
  const tokens = new Map<string, IssuedToken>();
  let port = 0;

  const pruneExpired = () => {
    const now = Date.now();
    for (const [k, v] of tokens) {
      if (v.expiresAt <= now) tokens.delete(k);
    }
  };

  const findToken = (provided: string | null): IssuedToken | undefined => {
    pruneExpired();
    if (!provided || !HEX_TOKEN_RE.test(provided)) return undefined;
    for (const entry of tokens.values()) {
      if (safeTokenMatch(provided, entry.token)) return entry;
    }
    return undefined;
  };

  const server = NodeHttp.createServer((req, res) => {
    if (!isAllowedHost(req.headers.host, port)) {
      res.writeHead(403, SECURITY_HEADERS).end();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    } catch {
      res.writeHead(400, SECURITY_HEADERS).end();
      return;
    }
    const issued = findToken(url.searchParams.get("t"));
    if (!issued) {
      res.writeHead(403, SECURITY_HEADERS).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/respond") {
      if (!issued.requestId) {
        res.writeHead(403, SECURITY_HEADERS).end();
        return;
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        res.writeHead(403, SECURITY_HEADERS).end();
        return;
      }
      const origin = req.headers.origin;
      if (
        origin &&
        origin !== `http://127.0.0.1:${port}` &&
        origin !== `http://localhost:${port}` &&
        origin !== `http://[::1]:${port}`
      ) {
        res.writeHead(403, SECURITY_HEADERS).end();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      let tooLarge = false;
      req.on("data", (chunk: Buffer) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_POST_BYTES) {
          tooLarge = true;
          res.writeHead(413, SECURITY_HEADERS).end();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooLarge) return;
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const scope = form.get("scope") as ConsentScope | null;
        const requestId = form.get("requestId");
        // Strictly enforce that POST can only resolve the exact requestId bound to this token.
        if (
          !requestId ||
          requestId !== issued.requestId ||
          !scope ||
          !ACCEPTED_SCOPES.includes(scope)
        ) {
          res.writeHead(400, SECURITY_HEADERS).end();
          return;
        }
        // Single-use: burn token immediately upon decision.
        tokens.delete(issued.token);
        const say = (status: number, text: string) => {
          const headers = { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" };
          res.writeHead(status, headers);
          res.end(
            `<!DOCTYPE html><meta charset="utf-8"><title>Vixi Computer Use</title><body style="font:15px system-ui;max-width:640px;margin:2rem auto"><p>${escapeHtml(text)}</p></body>`,
          );
        };
        const lost = () =>
          say(410, "This request is no longer waiting. Ask your agent to try again.");
        ask({ method: "consent.respond", params: { requestId, scope } }).then(
          (answer) =>
            (answer as { ok?: boolean }).ok
              ? say(200, `Decision recorded (${scope}). You can close this tab.`)
              : lost(),
          lost,
        );
      });
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, SECURITY_HEADERS).end();
      return;
    }
    ask({ method: "consent.list" }).then(
      (pending) => {
        const list = pending as ConsentRequest[];
        const match = issued.requestId
          ? list.find((p) => p.requestId === issued.requestId)
          : undefined;
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
        });
        res.end(renderPage(issued.token, match, issued.setupActions ?? []));
      },
      () => res.writeHead(502, SECURITY_HEADERS).end(),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  port = (server.address() as { port: number }).port;
  return {
    issueUrl(opts) {
      pruneExpired();
      while (tokens.size >= MAX_TOKENS) {
        const oldest = tokens.keys().next().value;
        if (oldest === undefined) break;
        tokens.delete(oldest);
      }
      const token = NodeCrypto.randomBytes(24).toString("hex");
      tokens.set(token, {
        token,
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
        ...(opts.setupActions ? { setupActions: opts.setupActions } : {}),
        expiresAt: Date.now() + TOKEN_TTL_MS,
      });
      return `http://127.0.0.1:${port}/?t=${token}`;
    },
    close: () => {
      tokens.clear();
      server.close();
    },
  };
}
