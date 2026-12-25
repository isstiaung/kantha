// The only thing the market layer needs from the host: HTTP GET. The platform supplies it
// (Tauri HTTP plugin in the app, window.fetch in the browser preview, a fake in tests).
// Pure TS: no Tauri, no DOM.

import { asWritten, t } from "@/strings";

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
  /** The raw body, for a binary download (IBJA's PDF). */
  bytes?(): Promise<Uint8Array>;
}

export type HttpGet = (url: string, init?: { headers?: Record<string, string> }) => Promise<HttpResponse>;

export class HttpError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    body?: string,
  ) {
    const said = body ? body.replace(/\s+/g, " ").slice(0, 160) : "";
    const host = asWritten(new URL(url).host);
    // the status and what the server said are kept as they came; the price source is named by whoever reports this
    super(said ? t("market.sourceError.httpSaid", { status, host, body: asWritten(said) }) : t("market.sourceError.http", { status, host }));
    this.name = "HttpError";
    this.said = said;
  }
  /** The start of what the server answered, as it came: a reader looks here (a feed's own error code), never in the message. */
  readonly said: string;
}

/** The feed does not list what was asked: an HTTP 404. Asking again gets the same answer. */
export function isNotFound(e: unknown): boolean {
  return e instanceof HttpError && e.status === 404;
}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RetryOptions {
  /** Retries after the first attempt (default 3). */
  maxRetries?: number;
  /** First backoff; doubles each retry (default 500ms). */
  baseDelayMs?: number;
  sleep?: Sleep;
}

/** 429 (rate limited) and 5xx are transient; everything else is the caller's problem. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Wrap an HttpGet so transient failures are retried with exponential backoff.
 * Thrown errors (offline, DNS, CORS) are not retried: when the network is down, retrying every
 * instrument three times would turn a quick failure into minutes of waiting.
 */
export function withRetry(http: HttpGet, opts: RetryOptions = {}): HttpGet {
  const maxRetries = opts.maxRetries ?? 3;
  const base = opts.baseDelayMs ?? 500;
  const sleep = opts.sleep ?? realSleep;
  return async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      const res = await http(url, init);
      if (!isRetryableStatus(res.status) || attempt >= maxRetries) return res;
      await sleep(base * 2 ** attempt);
    }
  };
}

/** GET a body as text; non-2xx becomes an HttpError carrying a snippet of the body. */
/** Attempts at reading a body whose connection dropped mid-way ("terminated"); a GET is safe to repeat. */
export const BODY_READ_ATTEMPTS = 3;

export async function getText(http: HttpGet, url: string, headers?: Record<string, string>, opts: { attempts?: number; sleep?: Sleep } = {}): Promise<string> {
  const attempts = opts.attempts ?? BODY_READ_ATTEMPTS;
  const sleep = opts.sleep ?? realSleep;
  for (let attempt = 1; ; attempt++) {
    const res = await http(url, headers ? { headers } : undefined);
    try {
      const body = await res.text();
      if (res.status < 200 || res.status >= 300) throw new HttpError(url, res.status, body);
      return body;
    } catch (e) {
      // a status error is final; a body that could not be read is a dropped connection, worth another request
      if (e instanceof HttpError || attempt >= attempts) throw e;
      await sleep(250 * attempt);
    }
  }
}

/** GET and parse JSON. The result is `unknown`; parsers validate shape themselves. */
export async function getJson(http: HttpGet, url: string, headers?: Record<string, string>): Promise<unknown> {
  const text = await getText(http, url, headers);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(t("market.sourceError.notJson", { host: asWritten(new URL(url).host), start: asWritten(text.replace(/\s+/g, " ").slice(0, 120)) }));
  }
}
