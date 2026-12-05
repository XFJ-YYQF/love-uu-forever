// KV 结构
//   cfg:<id> -> { name, target, created }   渠道配置(后台增删改)
//   ch:<id>  -> { count, first, last, country }   统计数据
const RESERVED = new Set(["admin", "api", "stats"]);
const ID_RE = /^[a-z0-9_-]{1,32}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const authed = (req, env) =>
  !!env.ADMIN_KEY && req.headers.get("Authorization") === `Bearer ${env.ADMIN_KEY}`;

async function listAll(env, prefix) {
  const out = {};
  let cursor;
  do {
    const r = await env.TRACK.list({ prefix, cursor });
    await Promise.all(
      r.keys.map(async ({ name }) => {
        out[name.slice(prefix.length)] = await env.TRACK.get(name, "json");
      })
    );
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out;
}

async function record(env, id, req) {
  const key = `ch:${id}`;
  const old = (await env.TRACK.get(key, "json")) ?? { count: 0 };
  const now = new Date().toISOString();
  await env.TRACK.put(
    key,
    JSON.stringify({
      count: old.count + 1,
      first: old.first ?? now,
      last: now,
      country: req.cf?.country ?? old.country ?? "",
    })
  );
}

const validTarget = (t) =>
  typeof t === "string" &&
  t.length <= 2048 &&
  (/^\/(?!\/)/.test(t) || /^https?:\/\//i.test(t));

async function api(req, env, url) {
  if (!authed(req, env)) return json({ error: "未授权" }, 401);

  const parts = url.pathname.split("/").filter(Boolean); // ["api","channels",id?,action?]
  if (parts[1] !== "channels") return json({ error: "Not Found" }, 404);
  const id = parts[2]?.toLowerCase();

  // GET /api/channels
  if (!id && req.method === "GET") {
    const [cfg, stats] = await Promise.all([listAll(env, "cfg:"), listAll(env, "ch:")]);
    const list = Object.entries(cfg).map(([cid, c]) => ({
      id: cid,
      ...c,
      count: 0,
      ...(stats[cid] ?? {}),
    }));
    list.sort((a, b) => b.count - a.count);
    return json({ channels: list });
  }

  // POST /api/channels   { id, name, target }  新增或更新
  if (!id && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const cid = String(b.id ?? "").toLowerCase();
    if (!ID_RE.test(cid) || RESERVED.has(cid))
      return json({ error: "路径只能包含字母、数字、-、_(最长 32 位),且不能为保留词" }, 400);
    if (!validTarget(b.target))
      return json({ error: "目标需以 / 或 http(s):// 开头" }, 400);
    const old = await env.TRACK.get(`cfg:${cid}`, "json");
    await env.TRACK.put(
      `cfg:${cid}`,
      JSON.stringify({
        name: String(b.name || cid).slice(0, 64),
        target: b.target,
        created: old?.created ?? new Date().toISOString(),
      })
    );
    return json({ ok: true });
  }

  if (!ID_RE.test(id ?? "")) return json({ error: "Bad id" }, 400);

  // POST /api/channels/:id/reset  清零统计
  if (parts[3] === "reset" && req.method === "POST") {
    await env.TRACK.delete(`ch:${id}`);
    return json({ ok: true });
  }

  // DELETE /api/channels/:id  删除渠道及其统计
  if (!parts[3] && req.method === "DELETE") {
    await Promise.all([env.TRACK.delete(`cfg:${id}`), env.TRACK.delete(`ch:${id}`)]);
    return json({ ok: true });
  }

  return json({ error: "Not Found" }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/")) return api(req, env, url);

    const id = url.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();

    if (ID_RE.test(id) && !RESERVED.has(id)) {
      const cfg = await env.TRACK.get(`cfg:${id}`, "json");
      if (cfg) {
        if (req.method === "GET") ctx.waitUntil(record(env, id, req));
        return new Response(null, {
          status: 302,
          headers: {
            Location: new URL(cfg.target, url).href,
            "Cache-Control": "no-store",
          },
        });
      }
    }

    // 显式映射
    if (id === "admin") {
      return env.ASSETS.fetch(new Request(new URL("/admin.html", url), req));
    }
    return env.ASSETS.fetch(req);
  },
};
