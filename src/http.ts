import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleHook } from "./hook.js";
import type { ApiKeys, Identity } from "./keys.js";
import { createServer } from "./server.js";
import type { Store } from "./store.js";

export interface HttpOptions {
  store: Store;
  keys: ApiKeys;
  /** Max request body size. Hook payloads can carry whole files. */
  maxBodyBytes?: number;
  log?: (line: string) => void;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  const m = typeof h === "string" ? /^Bearer\s+(\S+)$/i.exec(h) : null;
  return m?.[1];
}

export function createHttpServer(opts: HttpOptions): Server {
  const { store, keys } = opts;
  const maxBody = opts.maxBodyBytes ?? 5 * 1024 * 1024;
  const log = opts.log ?? (() => {});

  async function route(req: IncomingMessage, res: ServerResponse): Promise<string | undefined> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;

    if (path === "/healthz" && req.method === "GET") {
      send(res, 200, { ok: true });
      return undefined;
    }
    if (path !== "/mcp" && path !== "/ingest/claude-code") {
      send(res, 404, { error: "not found" });
      return undefined;
    }

    const key = bearer(req);
    const identity: Identity | undefined = key
      ? await keys.authenticate(key)
      : undefined;
    if (!identity) {
      res.setHeader("www-authenticate", "Bearer");
      send(res, 401, { error: "missing or invalid API key" });
      return undefined;
    }

    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      send(
        res,
        405,
        path === "/mcp"
          ? { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }
          : { error: "method not allowed" },
      );
      return identity.agent;
    }

    const body = await readJson(req, maxBody);

    if (path === "/mcp") {
      // Stateless: a fresh server+transport per request; all state is in Postgres.
      const server = createServer(store, identity);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } else {
      // The agent name comes from the key, never from the payload.
      const result = await handleHook(store, body, {
        PLENUM_AGENT_NAME: identity.agent,
      });
      send(res, 200, { stdout: result.stdout ?? null });
    }
    return identity.agent;
  }

  return createHttp((req, res) => {
    const started = Date.now();
    // Keep a short snippet of error bodies so failures are explainable in logs.
    // Never log request bodies or success responses (they can hold file contents).
    let errorBody = "";
    const capture = (chunk: unknown) => {
      if (res.statusCode < 400 || errorBody.length >= 200) return;
      if (typeof chunk === "string") errorBody += chunk;
      else if (chunk instanceof Uint8Array) errorBody += Buffer.from(chunk).toString("utf8");
      errorBody = errorBody.slice(0, 200);
    };
    const write = res.write.bind(res) as (...a: unknown[]) => boolean;
    const end = res.end.bind(res) as (...a: unknown[]) => ServerResponse;
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      capture(chunk);
      return write(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      capture(chunk);
      return end(chunk, ...rest);
    }) as typeof res.end;
    route(req, res)
      .catch((err: unknown) => {
        if (err instanceof HttpError) {
          if (!res.headersSent) send(res, err.status, { error: err.message });
        } else {
          log(`error: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) send(res, 500, { error: "internal error" });
        }
      })
      .finally(() => {
        const path = (req.url ?? "").split("?")[0];
        log(
          `${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms` +
            (errorBody ? ` ${errorBody}` : ""),
        );
      });
  });
}
