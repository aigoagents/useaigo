import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { ApiRequestError } from "@nktkas/hyperliquid";
import { GuardError, type Guard } from "./guard.ts";

export interface GuardAssets { page: string; fonts: Record<string, Uint8Array> }
export const newToken = () => randomBytes(24).toString("base64url");

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new GuardError("Send JSON.");
  let text = "";
  for await (const part of req.setEncoding("utf8")) { text += part; if (text.length > 16_384) throw new GuardError("That request is too long."); }
  try { const v = JSON.parse(text) as unknown; if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>; } catch { /* below */ }
  throw new GuardError("Send a JSON object.");
}
const same = (a: string, b: string) => { const [x, y] = [Buffer.from(a), Buffer.from(b)]; return x.length === y.length && timingSafeEqual(x, y); };

/**
 * Serves the owner's page and the agent's door on this computer only.
 * Each side has its own token. The agent's token opens nothing on the owner's side.
 */
export function guardServer(guard: Guard, tokens: { owner: string; agent: string }, assets: GuardAssets, savedRules: unknown, onRules: (rules: unknown) => void = () => {}, stamping?: () => string): Server {
  const owner: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
    "/owner/start": async (b) => ({ typedData: await guard.begin(b.owner, b.chainId, b.rules) }),
    "/owner/signature": async (b) => { await guard.finish(b.signature); const s = await guard.status(); if (s.on) onRules(s.rules); return {}; },
    "/owner/rules": async (b) => { onRules(await guard.setRules(b.rules)); return {}; },
    "/owner/pause": async (b) => { await guard.pause(b.paused === true); return {}; },
    "/owner/off": async () => { await guard.off(); return {}; },
    "/owner/decide": (b) => guard.decide(b.id, b.yes),
    "/owner/close": (b) => guard.closeNow(b.coin),
    "/owner/ties": (b) => guard.ties(b.address),
  };
  const agent: typeof owner = {
    "/agent/open": (b) => guard.propose(b),
    "/agent/close": (b) => guard.proposeClose(b.coin, b.reason),
    "/agent/ties": (b) => guard.ties(b.address),
  };

  return createServer(async (req, res) => {
    const answer = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
    };
    try {
      const port = req.socket.localPort;
      const here = [`127.0.0.1:${port}`, `localhost:${port}`];
      // A website the owner visits must not reach this server, not even through a domain that points here.
      if (!here.includes(req.headers.host ?? "")) return answer(403, { error: "Wrong address" });
      if (req.headers.origin && !here.some((h) => req.headers.origin === `http://${h}`)) return answer(403, { error: "Wrong origin" });
      const path = (req.url ?? "/").split("?")[0]!;

      if (req.method === "GET" && path === "/") {
        const nonce = randomBytes(16).toString("base64");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
        });
        res.end(assets.page.replaceAll("{{nonce}}", nonce));
        return;
      }
      const font = assets.fonts[path];
      if (req.method === "GET" && font) { res.writeHead(200, { "content-type": "font/woff2", "cache-control": "max-age=86400" }); res.end(font); return; }

      const given = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const side = path.startsWith("/owner/") ? "owner" : path.startsWith("/agent/") ? "agent" : undefined;
      if (!side) return answer(404, { error: "Not found" });
      if (!same(given, tokens[side])) return answer(401, { error: "Wrong or missing token" });
      if (req.method === "GET" && path === "/owner/state") return answer(200, { ...(await guard.status()), savedRules, ...(stamping && { stamping: stamping() }) });
      if (req.method === "GET" && path === "/agent/status") {
        const s = await guard.status();
        return answer(200, s.on ? { ...s, owner: undefined, warning: undefined, results: s.results.slice(0, 10) } : { on: false, why: s.why });
      }
      const run = (side === "owner" ? owner : agent)[path];
      if (!run || req.method !== "POST") return answer(404, { error: "Not found" });
      answer(200, await run(await body(req)));
    } catch (e) {
      if (e instanceof GuardError) return answer(400, { error: e.message });
      if (e instanceof ApiRequestError) return answer(502, { error: `Hyperliquid said: ${e.message}` });
      answer(502, { error: `That did not work: ${e instanceof Error ? e.message.split("\n")[0] : "unknown reason"}` });
    }
  });
}
