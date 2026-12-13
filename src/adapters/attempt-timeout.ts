import ky from "ky";
import { createFetch as createOfetch } from "ofetch";
import { createFetchClient } from "resilient-fetch-client";
import { fetchWithRetry } from "fetch-smartly";
import { createFetch as createResiliFetch } from "@resili/fetch";
import * as resilience from "fetch-resilience";
import * as flow from "flowshield";
import { CircuitBreaker, createCircuitFetch } from "ts-retry-circuit";
import { hedgePlugin } from "@fetchkit/ffetch/plugins/hedge";
import { createFfetchClient } from "./ffetch.js";
import { HttpStatusError } from "./competitors.js";
import type { FetchImplementation, RequestClient } from "./types.js";

export interface AttemptTimeoutOptions {
  attemptTimeoutMs: number;
  totalTimeoutMs?: number;
  retries: number;
  delayMs: number;
  hedgeDelayMs?: number;
}

export interface AttemptTimeoutAdapter {
  name: string;
  globalFetch?: boolean;
  totalDeadline?: boolean;
  hedge?: boolean;
  create(fetch: FetchImplementation, options: AttemptTimeoutOptions): RequestClient;
}

async function classified(fetch: FetchImplementation, input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, init);
  if (!response.ok) throw new HttpStatusError(response);
  return response;
}

export const attemptTimeoutAdapters: AttemptTimeoutAdapter[] = [
  { name: "ffetch", totalDeadline: true, hedge: true, create(fetch, o) {
    return createFfetchClient(fetch, {
      attemptTimeout: o.attemptTimeoutMs, retryOnTimeout: true, timeout: o.totalTimeoutMs ?? 0,
      retries: o.retries, retryDelay: o.delayMs,
      ...(o.hedgeDelayMs === undefined ? {} : { plugins: [hedgePlugin({ delay: o.hedgeDelayMs, maxHedges: 1 })] }),
    });
  } },
  { name: "ky", totalDeadline: true, create(fetch, o) {
    const client = ky.create({ fetch, timeout: o.attemptTimeoutMs, totalTimeout: o.totalTimeoutMs ?? false,
      retry: { limit: o.retries, methods: ["get"], statusCodes: [503], retryOnTimeout: true, delay: () => o.delayMs, jitter: false } });
    return (input, init) => client(input, init);
  } },
  { name: "ofetch", create(fetch, o) {
    const client = createOfetch({ fetch });
    return (input, init) => client.raw(String(input), {
      ...init, retry: o.retries, retryDelay: o.delayMs, timeout: o.attemptTimeoutMs, responseType: "stream",
    });
  } },
  { name: "resilient-fetch-client", totalDeadline: true, create(fetch, o) {
    const client = createFetchClient({ fetch, consoleLogHttpIssues: false, timeoutRequest: o.attemptTimeoutMs,
      ...(o.totalTimeoutMs === undefined ? {} : { timeoutTotal: o.totalTimeoutMs }),
      retries: { maxRetries: o.retries, initialDelay: o.delayMs, maxDelay: o.delayMs, exponent: 1, retryStatusCodes: [503], retryTimeout: true } });
    const request: RequestClient = async (input, init) => (await client).fetch(input, init);
    request.ready = client.then(() => undefined);
    request.dispose = async () => { await (await client).close({ timeout: 0 }); };
    return request;
  } },
  { name: "fetch-smartly", globalFetch: true, create(_fetch, o) {
    return (input, init) => fetchWithRetry<string>({
      url: String(input), method: "GET", ...(init?.signal ? { signal: init.signal } : {}), timeout: o.attemptTimeoutMs,
      retry: { maxRetries: o.retries, baseDelay: o.delayMs, maxDelay: o.delayMs, backoffFactor: 1, jitter: false, retryOn: [503] },
    });
  } },
  { name: "@resili/fetch", hedge: true, create(fetch, o) {
    const client = createResiliFetch({ fetch,
      retry: { maxAttempts: o.retries + 1, backoff: "fixed" as const, baseDelayMs: o.delayMs, maxDelayMs: o.delayMs, jitter: "none" as const },
      timeout: { perAttemptMs: o.attemptTimeoutMs },
      ...(o.hedgeDelayMs === undefined ? {} : { hedge: { delay: o.hedgeDelayMs, shouldAccept: (response: Response) => response.ok, abortLosers: true } }),
    });
    const request: RequestClient = (input, init) => client(input, init);
    request.dispose = () => client.destroy();
    return request;
  } },
  { name: "fetch-resilience", totalDeadline: true, create(fetch, o) {
    return resilience.wrap(fetch, [
      ...(o.totalTimeoutMs === undefined ? [] : [resilience.timeout({ ms: o.totalTimeoutMs })]),
      resilience.retry({ attempts: o.retries, backoff: "fixed", delayMs: o.delayMs, jitter: false, retryOn: [503] }),
      resilience.timeout({ ms: o.attemptTimeoutMs }),
    ]);
  } },
  { name: "flowshield", totalDeadline: true, hedge: true, create(fetch, o) {
    return (input, init) => {
      const attempt = () => flow.timeout({ ms: o.attemptTimeoutMs })(() => classified(fetch, input, init));
      const hedgeDelay = o.hedgeDelayMs;
      const branch = hedgeDelay === undefined ? attempt : () => flow.hedge({ hedgeDelay })(attempt);
      const retried = () => o.retries === 0 ? branch() : flow.retry({
        maxAttempts: o.retries + 1, delay: o.delayMs, backoff: "constant", ...(init?.signal ? { signal: init.signal } : {}),
      })(branch);
      return o.totalTimeoutMs === undefined ? retried() : flow.timeout({ ms: o.totalTimeoutMs })(retried);
    };
  } },
  { name: "ts-retry-circuit", globalFetch: true, create(_fetch, o) {
    return createCircuitFetch(new CircuitBreaker({
      failureThreshold: 100, cooldownPeriod: 1_000, maxRetries: o.retries, initialRetryDelay: o.delayMs, timeout: o.attemptTimeoutMs,
    }));
  } },
];
