import { createClient } from "@fetchkit/ffetch";
import type { ClientPlugin, FFetchOptions } from "@fetchkit/ffetch";
import type { FetchImplementation, RetryAdapter } from "./types.js";

// ffetch 5.8.0 plugins still declare undecorated promises without the index signature FFetchOptions expects.
type ClientOptions = Omit<FFetchOptions, "plugins"> & {
  plugins?: readonly ClientPlugin<Record<PropertyKey, unknown>>[];
};

export function createFfetchClient(
  fetch: FetchImplementation,
  options: ClientOptions = {},
) {
  return createClient({
    timeout: 0,
    retries: 0,
    ...options,
    fetchHandler: fetch,
  });
}

export const ffetchAdapter: RetryAdapter = {
  name: "ffetch",
  create(fetch, { retries, delayMs }) {
    return createFfetchClient(fetch, {
      retries,
      retryDelay: delayMs,
      throwOnHttpError: true,
      shouldRetry: ({ response, error }) =>
        response?.status === 503 || error !== undefined,
    });
  },
};
