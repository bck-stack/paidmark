import { vi } from "vitest";

export interface FetchCall {
  method: string;
  path: string;
  body: unknown;
}

type Handler = (body: unknown, path: string) => unknown;

/**
 * Stubs global `fetch` with routes keyed `"METHOD /path"` where the path is
 * a regular expression source (matched against pathname + search). Handlers
 * return the JSON body; return `{ __status, ...json }` for an error status.
 * Unknown routes answer 404 so a missing stub fails loudly.
 */
export function mockFetch(routes: Record<string, Handler>): FetchCall[] {
  const calls: FetchCall[] = [];
  const table = Object.entries(routes).map(([key, fn]) => {
    const [method, source] = key.split(" ") as [string, string];
    return { method, re: new RegExp(`^${source}$`), fn };
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname + url.search;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const route = table.find((r) => r.method === method && (r.re.test(path) || r.re.test(url.pathname)));
      if (!route) return new Response(JSON.stringify({ error: `no stub for ${method} ${path}` }), { status: 404 });
      const out = (await route.fn(body, path)) as Record<string, unknown> | null;
      const status = typeof out?.__status === "number" ? out.__status : 200;
      return new Response(JSON.stringify(out ?? {}), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}
