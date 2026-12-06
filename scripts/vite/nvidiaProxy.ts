/**
 * Same-origin proxy for the optional NVIDIA NIM intent adapter (design, "Optional NVIDIA NIM intent
 * adapter"; Requirements 19.1-19.10).
 *
 * Node-only: imported by `vite.config.ts` for both `server.proxy` and `preview.proxy`. The browser
 * calls `/api/nvidia/chat/completions`; this proxy adds the `Authorization` header server-side, so the
 * key never reaches client code, `import.meta.env`, a bundle, or a response body.
 *
 * Behavior:
 * - Only `POST /api/nvidia/chat/completions` is forwarded. Other paths get 404 and other methods get
 *   405, so the key cannot be used against any other upstream endpoint.
 * - When no usable key is configured, the proxy answers HTTP 503 `{ "error": "NVIDIA_API_KEY_UNSET" }`
 *   before any upstream connection is made.
 * - Any `Authorization` or `Cookie` header sent by the browser is removed; the proxy then sets
 *   `Authorization: Bearer <key>` only when a key exists.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProxyOptions } from "vite";

/** URL prefix the browser uses. */
export const NVIDIA_PROXY_PREFIX = "/api/nvidia";
/** The only browser-visible path that is forwarded. */
export const NVIDIA_CHAT_COMPLETIONS_PATH = "/api/nvidia/chat/completions";
/** Upstream base URL; the prefix rewrite leaves `/chat/completions`, which is appended to `/v1`. */
export const NVIDIA_PROXY_TARGET = "https://integrate.api.nvidia.com/v1";
/** Body returned with HTTP 503 when no key is configured. */
export const NVIDIA_KEY_UNSET_BODY = '{"error":"NVIDIA_API_KEY_UNSET"}';

/** Printable ASCII without whitespace: safe to place in a header value. */
const HEADER_SAFE_KEY = /^[\x21-\x7e]+$/;

/** Returns the trimmed key, or `undefined` when it is missing, blank, or not header-safe. */
export function usableNvidiaApiKey(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed !== "" && HEADER_SAFE_KEY.test(trimmed) ? trimmed : undefined;
}

/** Removes the `/api/nvidia` prefix: `/api/nvidia/chat/completions` -> `/chat/completions`. */
export function rewriteNvidiaPath(path: string): string {
  return path.startsWith(NVIDIA_PROXY_PREFIX) ? path.slice(NVIDIA_PROXY_PREFIX.length) : path;
}

function pathnameOf(url: string | undefined): string {
  if (url === undefined) return "";
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

function respondJson(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

/**
 * Pre-forwarding gate used as the proxy `bypass` hook. Returns `undefined` to let the request proceed
 * to the upstream, `false` for an unknown path (Vite answers 404), or the request URL after having
 * written a response itself (Vite then stops without forwarding).
 */
export function nvidiaProxyGate(
  getApiKey: () => string | undefined,
  req: IncomingMessage,
  res: ServerResponse | undefined,
): string | false | undefined {
  if (res === undefined) return false; // never proxy WebSocket upgrades
  if (pathnameOf(req.url) !== NVIDIA_CHAT_COMPLETIONS_PATH) return false;
  if (req.method !== "POST") {
    respondJson(res, 405, '{"error":"METHOD_NOT_ALLOWED"}', { Allow: "POST" });
    return req.url ?? NVIDIA_CHAT_COMPLETIONS_PATH;
  }
  if (usableNvidiaApiKey(getApiKey()) === undefined) {
    respondJson(res, 503, NVIDIA_KEY_UNSET_BODY);
    return req.url ?? NVIDIA_CHAT_COMPLETIONS_PATH;
  }
  return undefined;
}

type ProxyServer = Parameters<NonNullable<ProxyOptions["configure"]>>[0];

/**
 * Builds the `/api/nvidia` proxy entry. `getApiKey` is read on every request (not captured at
 * startup), so the key is only ever held by the Vite process.
 */
export function createNvidiaProxy(getApiKey: () => string | undefined): Record<string, ProxyOptions> {
  return {
    [NVIDIA_PROXY_PREFIX]: {
      target: NVIDIA_PROXY_TARGET,
      changeOrigin: true,
      rewrite: rewriteNvidiaPath,
      bypass: (req, res) => nvidiaProxyGate(getApiKey, req, res),
      configure: (proxy: ProxyServer) => {
        proxy.on("proxyReq", (proxyReq) => {
          proxyReq.removeHeader("authorization");
          proxyReq.removeHeader("cookie");
          const key = usableNvidiaApiKey(getApiKey());
          if (key !== undefined) proxyReq.setHeader("Authorization", `Bearer ${key}`);
        });
      },
    },
  };
}
