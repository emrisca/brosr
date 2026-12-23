import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PORT || 8788);
const DATA_FILE = process.env.DATA_FILE || "/data/space.json";

const DEFAULT_ROOMS = {
  canvas: [{ id: "canvas-main", name: "Main Canvas" }],
  chess: [{ id: "chess-main", name: "Main Table" }],
  notes: [{ id: "notes-main", name: "Shared Notes" }],
};

let store = {
  rooms: structuredClone(DEFAULT_ROOMS),
  previews: { canvas: {}, chess: {}, notes: {} },
  appearance: { theme: "linear", mode: "dark", customBg: "" },
};

// Ephemeral presence map: roomId -> Map<peerId, { name, kind, at }>
const presence = new Map();
const PRESENCE_TTL_MS = 18000;

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (parsed && parsed.rooms) store.rooms = parsed.rooms;
      if (parsed && parsed.previews) store.previews = parsed.previews;
      if (parsed && parsed.appearance) store.appearance = { ...store.appearance, ...parsed.appearance };
    }
  } catch (err) {
    console.error("Failed to load store:", err.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store));
      fs.renameSync(tmp, DATA_FILE);
    } catch (err) {
      console.error("Failed to save store:", err.message);
    }
  }, 400);
}

function activePresenceObj() {
  const now = Date.now();
  const out = {};
  for (const [roomId, peers] of presence.entries()) {
    const alive = [];
    for (const [peerId, info] of peers.entries()) {
      if (now - info.at > PRESENCE_TTL_MS) {
        peers.delete(peerId);
      } else {
        alive.push({ peerId, name: info.name, kind: info.kind });
      }
    }
    if (peers.size === 0) presence.delete(roomId);
    else out[roomId] = alive;
  }
  return out;
}

function readJson(req, limitBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

loadStore();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  try {
    if (req.method === "GET" && (p === "/space/health" || p === "/health")) {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && p === "/space/state") {
      // Strip heavy canvas full stroke state from summary response; keep thumb only
      const lightPreviews = {
        canvas: {},
        chess: store.previews.chess || {},
        notes: store.previews.notes || {},
      };
      for (const [id, entry] of Object.entries(store.previews.canvas || {})) {
        lightPreviews.canvas[id] = { thumb: entry.thumb || null, at: entry.at || 0 };
      }
      return sendJson(res, 200, {
        rooms: store.rooms,
        previews: lightPreviews,
        presence: activePresenceObj(),
        appearance: store.appearance,
      });
    }

    if (p === "/space/appearance") {
      if (req.method === "GET") {
        return sendJson(res, 200, { ok: true, appearance: store.appearance });
      }
      if (req.method === "PUT") {
        const body = await readJson(req, 12 * 1024 * 1024);
        if (body && typeof body === "object") {
          if (typeof body.theme === "string") store.appearance.theme = body.theme.slice(0, 40);
          if (body.mode === "dark" || body.mode === "light") store.appearance.mode = body.mode;
          if (typeof body.customBg === "string") store.appearance.customBg = body.customBg.slice(0, 10 * 1024 * 1024);
          store.appearance.updatedAt = Date.now();
          scheduleSave();
          return sendJson(res, 200, { ok: true, appearance: store.appearance });
        }
        return sendJson(res, 400, { error: "Invalid appearance payload" });
      }
    }

    if (req.method === "PUT" && p === "/space/rooms") {
      const body = await readJson(req);
      if (body && Array.isArray(body.canvas) && Array.isArray(body.chess) && Array.isArray(body.notes)) {
        store.rooms = {
          canvas: body.canvas.slice(0, 40).map((r) => ({ id: String(r.id).slice(0, 64), name: String(r.name || "Canvas").slice(0, 48) })),
          chess: body.chess.slice(0, 40).map((r) => ({ id: String(r.id).slice(0, 64), name: String(r.name || "Game").slice(0, 48) })),
          notes: body.notes.slice(0, 40).map((r) => ({ id: String(r.id).slice(0, 64), name: String(r.name || "Note").slice(0, 48) })),
        };
        scheduleSave();
        return sendJson(res, 200, { ok: true, rooms: store.rooms });
      }
      return sendJson(res, 400, { error: "Invalid rooms payload" });
    }

    const prevMatch = p.match(/^\/space\/preview\/(canvas|chess|notes)\/([^/]+)$/);
    if (prevMatch) {
      const kind = prevMatch[1];
      const roomId = decodeURIComponent(prevMatch[2]).slice(0, 64);
      if (req.method === "GET") {
        const entry = (store.previews[kind] && store.previews[kind][roomId]) || null;
        return sendJson(res, 200, { ok: true, entry });
      }
      if (req.method === "PUT") {
        const body = await readJson(req);
        if (!store.previews[kind]) store.previews[kind] = {};
        const prev = store.previews[kind][roomId] || {};
        store.previews[kind][roomId] = { ...prev, ...body, at: Date.now() };
        scheduleSave();
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === "POST" && p === "/space/presence") {
      const body = await readJson(req);
      const roomId = String(body.roomId || "").slice(0, 64);
      const peerId = String(body.peerId || "").slice(0, 64);
      const name = String(body.name || "Guest").trim().slice(0, 24) || "Guest";
      const kind = String(body.kind || "").slice(0, 16);
      if (!roomId || !peerId) return sendJson(res, 400, { error: "roomId and peerId required" });
      if (body.leave) {
        const m = presence.get(roomId);
        if (m) {
          m.delete(peerId);
          if (m.size === 0) presence.delete(roomId);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (!presence.has(roomId)) presence.set(roomId, new Map());
      presence.get(roomId).set(peerId, { name, kind, at: Date.now() });
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    return sendJson(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`brosr-space listening on :${PORT}, data=${DATA_FILE}`);
});
