// The public client uses API route types and Hono RPC independently of the core and server packages.
import { hc } from "hono/client";

import type { ApiRoutes } from "./routes.ts";

export type ApiClientOptions = {
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() =>
        | Readonly<Record<string, string>>
        | Promise<Readonly<Record<string, string>>>);
};

export function createApiClient(baseUrl: string, options?: ApiClientOptions) {
  return hc<ApiRoutes>(baseUrl, options);
}
