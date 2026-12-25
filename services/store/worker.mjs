/**
 * Small key-value store for the Paidmark server, which runs on a host without
 * a disk. GET ?prefix= lists, PUT ?key= writes JSON and `null` deletes;
 * ?bytes= reads and writes one base64 text and an empty one deletes.
 * Every call needs the bearer token. Files, file keys and sealed offers arrive
 * here encrypted: this store can lose them but not read them.
 */
const MAX_BODY = 200_000;
const MAX_BYTES_BODY = 1_500_000;
const MAX_ROWS = 5_000;

async function same(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

const refuse = (status, error) => Response.json({ error }, { status });

async function write(db, table, column, key, body, gone) {
  if (gone) await db.prepare(`DELETE FROM ${table} WHERE key = ?1`).bind(key).run();
  else await db.prepare(`INSERT INTO ${table} (key, ${column}, at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET ${column} = ?2, at = ?3`).bind(key, body, Date.now()).run();
  return Response.json({ ok: true });
}

export default {
  async fetch(request, env) {
    const auth = request.headers.get("authorization") ?? "";
    if (!env.STORE_TOKEN || !(await same(auth, `Bearer ${env.STORE_TOKEN}`))) return refuse(401, "unauthorized");
    const { searchParams } = new URL(request.url);
    const name = searchParams.get("bytes");
    if (request.method === "GET") {
      if (name !== null) return new Response((await env.DB.prepare("SELECT body FROM bytes WHERE key = ?1").bind(name).first("body")) ?? "");
      const prefix = searchParams.get("prefix") ?? "";
      const { results } = await env.DB.prepare("SELECT key, value FROM kv WHERE key >= ?1 AND key < ?2 ORDER BY key LIMIT ?3").bind(prefix, `${prefix}\u{10FFFF}`, MAX_ROWS).all();
      return Response.json(results.map((r) => ({ key: r.key, value: JSON.parse(r.value) })));
    }
    if (request.method !== "PUT") return refuse(405, "method not allowed");
    const key = name ?? searchParams.get("key") ?? "";
    if (!key || key.length > 300) return refuse(400, "bad key");
    const body = await request.text();
    if (body.length > (name === null ? MAX_BODY : MAX_BYTES_BODY)) return refuse(413, "too large");
    if (name !== null) return write(env.DB, "bytes", "body", key, body, body === "");
    try {
      return write(env.DB, "kv", "value", key, body, JSON.parse(body) === null);
    } catch (e) {
      if (e instanceof SyntaxError) return refuse(400, "not JSON");
      throw e;
    }
  },
};
