import { DurableObject } from "cloudflare:workers";

const SPA_ROUTES = new Set(["/", "/index.html", "/order", "/kitchen", "/display", "/admin"]);
const VALID_STATUSES = new Set(["pending", "preparing", "ready", "delivered", "cancelled"]);

function apiHeaders(extra = {}) {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-cache, no-store, must-revalidate",
    ...extra,
  };
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: apiHeaders(extraHeaders),
  });
}

function nowIso() {
  return new Date().toISOString();
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function formatDateDMY(date, includeTime = false) {
  const pad = (n) => String(n).padStart(2, "0");
  const d = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
  if (!includeTime) return d;
  return `${d} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function randomHex(bytes = 6) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function defaultDbState() {
  return {
    event_info: {
      id: `evt_${nowSec()}`,
      name: "Catering Evento Especial",
      created_at: nowIso(),
      turn_counter: 0,
      timer: {
        started_at: null,
        elapsed_seconds: 0,
        is_paused: false,
        paused_at: null,
      },
    },
    orders: [],
    deleted_orders: [],
  };
}

function sameOriginRequest(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const reqUrl = new URL(request.url);
    return originUrl.origin === reqUrl.origin;
  } catch {
    return false;
  }
}

function getCookie(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return "";
}

function urlsafeB64Encode(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function urlsafeB64Decode(str) {
  let s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const binary = atob(s);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function secureCompare(left, right) {
  const a = new TextEncoder().encode(String(left || ""));
  const b = new TextEncoder().encode(String(right || ""));
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function validAdminSession(request, env) {
  const password = String(env.SHAWARMA_ADMIN_PASSWORD || "");
  if (password.length < 16) return false;

  const token = getCookie(request, "shawarma_admin");
  const dotIdx = token.indexOf(".");
  if (dotIdx === -1) return false;

  const encoded = token.slice(0, dotIdx);
  const signature = token.slice(dotIdx + 1);
  if (!encoded || !signature) return false;

  const expected = await hmacSha256Hex(password, encoded);
  if (!secureCompare(expected, signature)) return false;

  try {
    const payload = JSON.parse(urlsafeB64Decode(encoded));
    return Number(payload.exp) > nowSec();
  } catch {
    return false;
  }
}

async function requireApiAuth(request, env) {
  const password = String(env.SHAWARMA_ADMIN_PASSWORD || "").trim();
  if (!password) return null;

  if (!sameOriginRequest(request)) {
    return jsonResponse({ error: "Origen no permitido" }, 403);
  }
  const ok = await validAdminSession(request, env);
  if (!ok) {
    return jsonResponse(
      { error: "Se requiere autenticación de administrador" },
      401,
      { "WWW-Authenticate": "Session" }
    );
  }
  return null;
}

async function parseJsonBody(request, fallback = null) {
  const text = await request.text();
  if (!text || !text.trim()) {
    if (fallback !== null) return fallback;
    throw new Error("Cuerpo JSON vacío");
  }
  return JSON.parse(text);
}

export class ShawarmaEventDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.clients = new Set();
    this.heartbeatTimer = null;
    this.encoder = new TextEncoder();

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archives (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
    `);
  }

  loadDb() {
    const rows = [...this.sql.exec("SELECT value FROM kv_state WHERE key = 'current_db'")];
    if (rows.length > 0 && rows[0].value) {
      try {
        return JSON.parse(rows[0].value);
      } catch {
        // Fallback to fresh state if corrupted
      }
    }
    const initial = defaultDbState();
    this.sql.exec(
      "INSERT OR REPLACE INTO kv_state (key, value) VALUES ('current_db', ?)",
      JSON.stringify(initial)
    );
    return initial;
  }

  saveDb(data) {
    this.sql.exec(
      "INSERT OR REPLACE INTO kv_state (key, value) VALUES ('current_db', ?)",
      JSON.stringify(data)
    );
    this.broadcastEvent("sync", data);
  }

  saveArchive(eventData, customKey = null) {
    const rawId = String(eventData?.event_info?.id || `evt_${nowSec()}`);
    const cleanId = rawId.replace(/[^a-zA-Z0-9_-]/g, "") || `evt_${nowSec()}`;
    let archiveId = customKey || cleanId;

    const existing = [...this.sql.exec("SELECT id FROM archives WHERE id = ?", archiveId)];
    if (existing.length > 0 && customKey === null) {
      // Match server.rb behavior: overwrite backup_<evt_id>.json on close/reset
    }

    const fileName = `backup_${archiveId}.json`;
    const createdAt = eventData?.event_info?.created_at || nowIso();
    this.sql.exec(
      `INSERT OR REPLACE INTO archives (id, file_name, created_at, updated_at, payload)
       VALUES (?, ?, ?, ?, ?)`,
      archiveId,
      fileName,
      createdAt,
      Date.now(),
      JSON.stringify(eventData)
    );
    return fileName;
  }

  saveUniqueArchive(eventData) {
    const rawId = String(eventData?.event_info?.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const base = rawId || `evt_${nowSec()}`;
    let archiveId = base;
    const existing = [...this.sql.exec("SELECT id FROM archives WHERE id = ?", archiveId)];
    if (existing.length > 0) {
      archiveId = `${base}_${nowSec()}`;
    }
    return this.saveArchive(eventData, archiveId);
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer || this.clients.size === 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
        return;
      }
      const chunk = this.encoder.encode(`event: ping\ndata: {"t":${nowSec()}}\n\n`);
      for (const client of [...this.clients]) {
        client.writer.write(chunk).catch(() => {
          this.removeClient(client);
        });
      }
    }, 15000);
  }

  removeClient(client) {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);
    try {
      client.writer.close().catch(() => {});
    } catch {
      // ignore
    }
    if (this.clients.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  broadcastEvent(eventType, payload) {
    if (this.clients.size === 0) return;
    const chunk = this.encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    for (const client of [...this.clients]) {
      client.writer.write(chunk).catch(() => {
        this.removeClient(client);
      });
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: apiHeaders() });
    }

    // 1. Auth login
    if (path === "/api/auth/login") {
      if (!sameOriginRequest(request)) {
        return jsonResponse({ error: "Origen no permitido" }, 403);
      }
      const password = String(this.env.SHAWARMA_ADMIN_PASSWORD || "");
      if (password.length < 16) {
        return jsonResponse(
          { error: "Configura SHAWARMA_ADMIN_PASSWORD con al menos 16 caracteres" },
          503
        );
      }
      let supplied = "";
      try {
        const body = await parseJsonBody(request, {});
        supplied = String(body.password || "");
      } catch {
        supplied = "";
      }
      if (!secureCompare(supplied, password)) {
        return jsonResponse({ error: "Clave incorrecta" }, 401);
      }
      const payload = { exp: nowSec() + 43200, nonce: randomHex(12) };
      const encoded = urlsafeB64Encode(JSON.stringify(payload));
      const signature = await hmacSha256Hex(password, encoded);
      const isHttps = url.protocol === "https:";
      let cookie = `shawarma_admin=${encoded}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`;
      if (isHttps) cookie += "; Secure";
      return jsonResponse({ status: "ok", expires_in: 43200 }, 200, { "Set-Cookie": cookie });
    }

    // 2. Ping
    if (path === "/api/ping") {
      return jsonResponse({ status: "ok", message: "pong", time: nowIso(), edge: "cloudflare" });
    }

    // 3. Info
    if (path === "/api/info") {
      const origin = url.origin;
      return jsonResponse({
        status: "ok",
        local_ip: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
        storage: {
          data_dir: "cloudflare-durable-object-sqlite",
          persistent_disk_mounted: true,
          database_file: "ShawarmaEventDO/sqlite",
          database_exists: true,
        },
        urls: {
          kiosk: `${origin}/?view=order`,
          kitchen: `${origin}/?view=kitchen`,
          display: `${origin}/?view=display`,
          admin: `${origin}/?view=admin`,
        },
      });
    }

    // All remaining endpoints check optional admin auth
    const authError = await requireApiAuth(request, this.env);
    if (authError) return authError;

    // 4. SSE Stream
    if (path === "/api/stream") {
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const client = { writer };
      this.clients.add(client);
      this.ensureHeartbeat();

      if (request.signal) {
        request.signal.addEventListener("abort", () => this.removeClient(client), { once: true });
      }

      const db = this.loadDb();
      const initPayload = this.encoder.encode(
        `: connected\n\nevent: init\ndata: ${JSON.stringify(db)}\n\n`
      );
      writer.write(initPayload).catch(() => this.removeClient(client));

      return new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // 5. GET / POST /api/orders
    if (path === "/api/orders") {
      const db = this.loadDb();
      if (method === "GET") {
        return jsonResponse(db);
      }
      if (method === "POST") {
        try {
          const body = await parseJsonBody(request);
          const incomingId = body.id ? String(body.id).trim() : null;

          if (incomingId) {
            const existingOrder = db.orders.find((o) => o.id === incomingId);
            if (existingOrder) {
              return jsonResponse(
                { status: "existing", order: existingOrder, event_info: db.event_info },
                200
              );
            }
          }

          const maxTurn = db.orders.reduce((max, o) => Math.max(max, Number(o.turn) || 0), 0);
          const counter = Number(db.event_info?.turn_counter) || 0;
          const turnNum = Math.max(counter, maxTurn) + 1;
          db.event_info.turn_counter = turnNum;

          const orderId = incomingId || `ord_${Date.now()}${Math.floor(Math.random() * 1000)}`;
          const ts = nowIso();

          const newOrder = {
            id: orderId,
            turn: turnNum,
            guest_name: String(body.guest_name || "Invitado").trim(),
            table: String(body.table || "").trim(),
            protein: body.protein || "Pollo",
            preset: body.preset || "Personalizado",
            is_bowl: Boolean(body.is_bowl),
            is_group: Boolean(body.is_group),
            items_count: parseInt(body.items_count, 10) || 1,
            items: Array.isArray(body.items) ? body.items : [],
            ingredients: Array.isArray(body.ingredients) ? body.ingredients : [],
            removed_ingredients: Array.isArray(body.removed_ingredients)
              ? body.removed_ingredients
              : [],
            added_extras: Array.isArray(body.added_extras) ? body.added_extras : [],
            notes: String(body.notes || "").trim(),
            operator: body.operator || "Dispositivo 1",
            quantity: parseInt(body.quantity, 10) || 1,
            status: "pending",
            created_at: ts,
            updated_at: ts,
          };

          db.orders.push(newOrder);

          if (!db.event_info.timer) {
            db.event_info.timer = {
              started_at: null,
              elapsed_seconds: 0,
              is_paused: false,
              paused_at: null,
            };
          }
          if (!db.event_info.timer.started_at) {
            db.event_info.timer.started_at = ts;
          }

          this.saveDb(db);
          return jsonResponse(
            { status: "created", order: newOrder, event_info: db.event_info },
            201
          );
        } catch (err) {
          return jsonResponse({ error: err.message }, 400);
        }
      }
    }

    // 6. POST / PATCH /api/orders/status
    if (path === "/api/orders/status" && (method === "POST" || method === "PATCH")) {
      try {
        const body = await parseJsonBody(request);
        const db = this.loadDb();
        const order = db.orders.find((o) => o.id === body.id);
        if (!order) return jsonResponse({ error: "Order not found" }, 404);

        const ts = nowIso();
        const newStatus = body.status;
        order.status = newStatus;
        order.updated_at = ts;
        if (newStatus === "preparing" && !order.preparing_at) order.preparing_at = ts;
        if (newStatus === "ready") order.prepared_at = ts;
        if (newStatus === "delivered") {
          if (!order.prepared_at) order.prepared_at = ts;
          order.delivered_at = ts;
        }
        this.saveDb(db);
        return jsonResponse({ status: "ok", order });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 7. POST /api/orders/ack
    if (path === "/api/orders/ack" && method === "POST") {
      try {
        const body = await parseJsonBody(request);
        const db = this.loadDb();
        const order = db.orders.find(
          (o) => o.id === body.id || String(o.turn) === String(body.id)
        );
        if (!order) return jsonResponse({ error: "Order not found" }, 404);

        const ts = nowIso();
        order.guest_ack = true;
        order.guest_ack_at = ts;
        order.updated_at = ts;
        this.saveDb(db);
        return jsonResponse({ status: "ok", order });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 8. POST /api/orders/bulk_restore
    if (path === "/api/orders/bulk_restore" && method === "POST") {
      try {
        const body = await parseJsonBody(request);
        let incomingOrders = Array.isArray(body.orders) ? body.orders : [];
        const db = this.loadDb();

        const resetAt = Number(db.event_info?.reset_at) || 0;
        if (resetAt > 0) {
          incomingOrders = incomingOrders.filter((ord) => {
            const parsed = Date.parse(ord?.created_at || "");
            const ordSec = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
            return ordSec >= resetAt;
          });
        }

        const existingIds = new Set(db.orders.map((o) => o.id));
        let added = 0;
        for (const ord of incomingOrders) {
          if (ord && !existingIds.has(ord.id)) {
            db.orders.push(ord);
            existingIds.add(ord.id);
            added += 1;
          }
        }

        const maxTurn = db.orders.reduce((max, o) => Math.max(max, Number(o.turn) || 0), 0);
        db.event_info.turn_counter = Math.max(Number(db.event_info.turn_counter) || 0, maxTurn);

        if (added > 0) this.saveDb(db);
        return jsonResponse({ status: "ok", added, total: db.orders.length, db });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 9. POST /api/orders/update
    if (path === "/api/orders/update" && method === "POST") {
      try {
        const body = await parseJsonBody(request);
        const db = this.loadDb();
        const order = db.orders.find((o) => o.id === body.id);
        if (!order) return jsonResponse({ error: "Order not found" }, 404);

        order.guest_name = String(body.guest_name || order.guest_name || "").trim();
        order.table = String(body.table || "").trim();
        order.protein = body.protein || order.protein;
        order.preset = body.preset || order.preset;
        order.is_bowl = Boolean(body.is_bowl);
        order.ingredients = Array.isArray(body.ingredients) ? body.ingredients : order.ingredients;
        order.removed_ingredients = Array.isArray(body.removed_ingredients)
          ? body.removed_ingredients
          : [];
        order.notes = String(body.notes || "").trim();
        if (Object.prototype.hasOwnProperty.call(body, "is_group")) {
          order.is_group = Boolean(body.is_group);
        }
        if (Array.isArray(body.items) && body.items.length > 0) {
          order.items = body.items;
          order.items_count = parseInt(body.items_count, 10) || body.items.length;
          order.quantity = parseInt(body.quantity, 10) || body.items.length;
        } else if (!order.is_group) {
          order.items = [
            {
              protein: order.protein,
              preset: order.preset,
              is_bowl: order.is_bowl,
              ingredients: order.ingredients,
              removed_ingredients: order.removed_ingredients,
              notes: order.notes,
            },
          ];
          order.items_count = 1;
          order.quantity = 1;
        }
        order.updated_at = nowIso();
        this.saveDb(db);
        return jsonResponse({ status: "ok", order });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 10. POST /api/orders/delete
    if (path === "/api/orders/delete" && method === "POST") {
      try {
        const body = await parseJsonBody(request);
        const orderId = body.id;
        const db = this.loadDb();
        if (!Array.isArray(db.deleted_orders)) db.deleted_orders = [];
        const target = db.orders.find((o) => o.id === orderId);
        if (!target) return jsonResponse({ error: "Order not found" }, 404);

        const deletedEntry = {
          id: target.id,
          turn: target.turn,
          guest_name: target.guest_name,
          table: target.table,
          protein: target.protein,
          preset: target.preset,
          is_bowl: Boolean(target.is_bowl),
          is_group: Boolean(target.is_group),
          items_count: target.items_count || 1,
          notes: target.notes,
          operator: target.operator,
          created_at: target.created_at,
          deleted_at: nowIso(),
        };

        db.deleted_orders = db.deleted_orders.filter(
          (d) => d.id !== orderId && String(d.turn) !== String(target.turn)
        );
        db.deleted_orders.push(deletedEntry);
        db.orders = db.orders.filter((o) => o.id !== orderId);

        if (db.orders.length === 0 && db.deleted_orders.length === 0) {
          db.event_info.turn_counter = 0;
        }
        this.saveDb(db);
        return jsonResponse({
          status: "ok",
          deleted_id: orderId,
          deleted_order: deletedEntry,
          db,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 11. POST /api/event/timer
    if (path === "/api/event/timer" && method === "POST") {
      try {
        const body = await parseJsonBody(request);
        const action = body.action;
        const db = this.loadDb();
        if (!db.event_info.timer) {
          db.event_info.timer = {
            started_at: null,
            elapsed_seconds: 0,
            is_paused: false,
            paused_at: null,
          };
        }
        const timer = db.event_info.timer;

        if (action === "start") {
          if (!timer.started_at) timer.started_at = nowIso();
          timer.is_paused = false;
          timer.paused_at = null;
        } else if (action === "toggle_pause") {
          if (!timer.started_at) {
            timer.started_at = nowIso();
            timer.is_paused = false;
            timer.paused_at = null;
          } else if (timer.is_paused) {
            timer.is_paused = false;
            if (timer.paused_at && timer.started_at) {
              const pausedMs = Date.parse(timer.paused_at);
              const startedMs = Date.parse(timer.started_at);
              if (Number.isFinite(pausedMs) && Number.isFinite(startedMs)) {
                const pauseDurMs = Math.max(0, Date.now() - pausedMs);
                timer.started_at = new Date(startedMs + pauseDurMs).toISOString();
              }
            }
            timer.paused_at = null;
          } else {
            timer.is_paused = true;
            timer.paused_at = nowIso();
          }
        } else if (action === "reset") {
          timer.started_at = null;
          timer.elapsed_seconds = 0;
          timer.is_paused = false;
          timer.paused_at = null;
        }

        this.saveDb(db);
        return jsonResponse({ status: "ok", timer, event_info: db.event_info });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 12. POST /api/event/reset_turns
    if (path === "/api/event/reset_turns" && method === "POST") {
      try {
        const db = this.loadDb();
        db.event_info.turn_counter = 0;
        this.saveDb(db);
        return jsonResponse({ status: "ok", event_info: db.event_info });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 13. POST /api/event/meta
    if (path === "/api/event/meta" && method === "POST") {
      try {
        const body = await parseJsonBody(request, {});
        const db = this.loadDb();
        if (!db.event_info) db.event_info = {};

        if (Object.prototype.hasOwnProperty.call(body, "contracted_qty")) {
          db.event_info.contracted_qty = Math.max(parseInt(body.contracted_qty, 10) || 0, 0);
        }
        if (Object.prototype.hasOwnProperty.call(body, "owner_name")) {
          const owner = String(body.owner_name || "").trim().slice(0, 120);
          db.event_info.owner_name = owner;
          db.event_info.name = owner || "Catering Evento Especial";
        }
        if (body.finances && typeof body.finances === "object" && !Array.isArray(body.finances)) {
          if (!db.event_info.finances || typeof db.event_info.finances !== "object") {
            db.event_info.finances = {};
          }
          for (const [k, v] of Object.entries(body.finances)) {
            db.event_info.finances[String(k).slice(0, 64)] = v;
          }
        }
        this.saveDb(db);
        return jsonResponse({ status: "ok", event_info: db.event_info });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 14. POST /api/event/chat
    if (path === "/api/event/chat" && method === "POST") {
      try {
        const body = await parseJsonBody(request, {});
        const db = this.loadDb();
        if (!db.event_info) db.event_info = {};
        if (!Array.isArray(db.event_info.chat_messages)) db.event_info.chat_messages = [];

        if (body.action === "clear") {
          db.event_info.chat_messages = [];
        } else {
          const textMsg = String(body.text || "").trim().slice(0, 300);
          if (textMsg) {
            db.event_info.chat_messages.push({
              id: `msg_${Date.now()}_${randomHex(2)}`,
              sender: String(body.sender || "Equipo").trim().slice(0, 60),
              stage: String(body.stage || "Todos").trim().slice(0, 40),
              text: textMsg,
              created_at: nowIso(),
            });
            if (db.event_info.chat_messages.length > 80) {
              db.event_info.chat_messages = db.event_info.chat_messages.slice(-80);
            }
          }
        }
        this.saveDb(db);
        return jsonResponse({ status: "ok", event_info: db.event_info });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 15. POST /api/event/reset
    if (path === "/api/event/reset" && method === "POST") {
      try {
        const body = await parseJsonBody(request, {});
        const eventName = body.name || `Evento ${formatDateDMY(new Date(), true)}`;
        const saveBackup = body.save_backup !== false;

        const currentDb = this.loadDb();
        let backupSaved = false;
        if (saveBackup && Array.isArray(currentDb.orders) && currentDb.orders.length > 0) {
          this.saveArchive(currentDb);
          backupSaved = true;
        }

        const newDb = {
          event_info: {
            id: `evt_${nowSec()}`,
            name: eventName,
            created_at: nowIso(),
            turn_counter: 0,
            reset_at: nowSec(),
            timer: {
              started_at: null,
              elapsed_seconds: 0,
              is_paused: false,
              paused_at: null,
            },
          },
          orders: [],
          deleted_orders: [],
        };

        this.saveDb(newDb);
        this.broadcastEvent("event_reset", newDb);
        return jsonResponse({
          status: "reset_ok",
          data: newDb,
          closed_event: currentDb,
          backup_saved: backupSaved,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 16. POST /api/event/close_and_start_next
    if (path === "/api/event/close_and_start_next" && method === "POST") {
      try {
        const body = await parseJsonBody(request, {});
        const eventName = body.name || `Evento ${formatDateDMY(new Date(), false)}`;

        const currentDb = this.loadDb();
        const backupFile = this.saveArchive(currentDb);

        const newDb = {
          event_info: {
            id: `evt_${nowSec()}`,
            name: eventName,
            created_at: nowIso(),
            turn_counter: 0,
            reset_at: nowSec(),
            timer: {
              started_at: null,
              elapsed_seconds: 0,
              is_paused: false,
              paused_at: null,
            },
          },
          orders: [],
          deleted_orders: [],
        };

        this.saveDb(newDb);
        this.broadcastEvent("event_reset", newDb);
        return jsonResponse({
          status: "ok",
          data: newDb,
          closed_event: currentDb,
          backup_file: backupFile,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 17. POST /api/event/restore
    if (path === "/api/event/restore") {
      if (method !== "POST") {
        return jsonResponse({ error: "Método no permitido" }, 405);
      }
      try {
        const payload = await parseJsonBody(request);
        const restored = payload.event;
        const info = restored && typeof restored === "object" ? restored.event_info : null;
        const orders = restored && typeof restored === "object" ? restored.orders : null;

        let valid =
          info &&
          typeof info === "object" &&
          typeof info.id === "string" &&
          Array.isArray(orders) &&
          orders.length <= 10000;

        if (valid) {
          const seen = new Set();
          valid = orders.every((order) => {
            if (
              !order ||
              typeof order !== "object" ||
              typeof order.id !== "string" ||
              !/^[1-9]\d*$/.test(String(order.turn)) ||
              !VALID_STATUSES.has(order.status)
            ) {
              return false;
            }
            if (seen.has(order.id)) return false;
            seen.add(order.id);
            return true;
          });
        }

        if (!valid) {
          return jsonResponse(
            { error: "El evento de respaldo no tiene una estructura válida" },
            422
          );
        }

        const current = this.loadDb();
        let backupSaved = false;
        if (Array.isArray(current.orders) && current.orders.length > 0) {
          this.saveUniqueArchive(current);
          backupSaved = true;
        }

        const restoredDb = JSON.parse(JSON.stringify(restored));
        const maxOrderTurn = orders.reduce((m, o) => Math.max(m, Number(o.turn) || 0), 0);
        restoredDb.event_info.restored_from = info.id;
        restoredDb.event_info.restored_at = nowIso();
        restoredDb.event_info.id = `evt_restore_${nowSec()}_${randomHex(3)}`;
        restoredDb.event_info.turn_counter = Math.max(
          Number(info.turn_counter) || 0,
          maxOrderTurn
        );
        if (!Array.isArray(restoredDb.deleted_orders)) restoredDb.deleted_orders = [];

        this.saveDb(restoredDb);
        this.broadcastEvent("event_reset", restoredDb);
        return jsonResponse({
          status: "restored",
          data: restoredDb,
          backup_saved: backupSaved,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 18. GET /api/vault/archives
    if (path === "/api/vault/archives") {
      try {
        const rows = [
          ...this.sql.exec(
            "SELECT id, file_name, created_at, payload FROM archives ORDER BY updated_at DESC"
          ),
        ];
        const archives = [];
        for (const row of rows) {
          try {
            const data = JSON.parse(row.payload);
            const orders = Array.isArray(data.orders) ? data.orders : [];
            const eventInfo = data.event_info || {};
            archives.push({
              id: eventInfo.id || row.id,
              name: eventInfo.name || "Evento Catering",
              date: eventInfo.created_at || row.created_at,
              total_orders: orders.length,
              orders,
              timer: eventInfo.timer || null,
              event_info: eventInfo,
              deleted_orders: Array.isArray(data.deleted_orders) ? data.deleted_orders : [],
            });
          } catch {
            // Skip malformed archive row
          }
        }
        return jsonResponse({ status: "ok", archives });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 19. POST /api/vault/archives/delete
    if (path === "/api/vault/archives/delete" && method === "POST") {
      try {
        const payload = await parseJsonBody(request, {});
        const targetId = String(payload.id || "").trim();
        const deletedFiles = [];

        if (targetId) {
          const cleanId = targetId.replace(/[^a-zA-Z0-9_-]/g, "");
          const rawId = cleanId.replace(/^backup_/, "");
          const rows = [...this.sql.exec("SELECT id, file_name, payload FROM archives")];
          for (const row of rows) {
            let internalId = "";
            try {
              const parsed = JSON.parse(row.payload);
              internalId = String(parsed?.event_info?.id || "");
            } catch {
              internalId = "";
            }
            const baseNoExt = String(row.file_name || "").replace(/\.json$/, "");
            if (
              row.id === targetId ||
              row.id === cleanId ||
              row.id === rawId ||
              baseNoExt === cleanId ||
              internalId === targetId ||
              internalId === cleanId ||
              internalId === rawId
            ) {
              this.sql.exec("DELETE FROM archives WHERE id = ?", row.id);
              deletedFiles.push(row.file_name);
            }
          }
        }

        if (deletedFiles.length === 0) {
          return jsonResponse(
            { error: "No se encontró el respaldo", deleted_id: targetId },
            404
          );
        }
        return jsonResponse({
          status: "ok",
          deleted_id: targetId,
          deleted_files: deletedFiles,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 20. POST /api/vault/archives/clear
    if (path === "/api/vault/archives/clear" && method === "POST") {
      try {
        const rows = [...this.sql.exec("SELECT file_name FROM archives")];
        const files = rows.map((r) => r.file_name);
        this.sql.exec("DELETE FROM archives");
        return jsonResponse({ status: "ok", cleared_count: files.length, files });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    // 21. POST /api/vault/archives/import (clean migration from Render preserving exact IDs & dates)
    if (path === "/api/vault/archives/import" && method === "POST") {
      try {
        const body = await parseJsonBody(request, {});
        const archives = Array.isArray(body.archives) ? body.archives : [];
        let importedCount = 0;

        for (const item of archives) {
          if (!item || typeof item !== "object") continue;
          const eventInfo = item.event_info && typeof item.event_info === "object"
            ? item.event_info
            : { id: item.id, name: item.name, created_at: item.date, timer: item.timer || null };
          const rawId = String(eventInfo.id || item.id || `evt_${nowSec()}_${importedCount}`);
          const cleanId = rawId.replace(/[^a-zA-Z0-9_-]/g, "") || `evt_${nowSec()}_${importedCount}`;
          const createdAt = eventInfo.created_at || item.date || nowIso();
          const parsedMs = Date.parse(createdAt);
          const updatedAt = Number.isFinite(parsedMs) ? parsedMs : Date.now();
          const payload = {
            event_info: eventInfo,
            orders: Array.isArray(item.orders) ? item.orders : [],
            deleted_orders: Array.isArray(item.deleted_orders) ? item.deleted_orders : [],
          };
          this.sql.exec(
            `INSERT OR REPLACE INTO archives (id, file_name, created_at, updated_at, payload)
             VALUES (?, ?, ?, ?, ?)`,
            cleanId,
            `backup_${cleanId}.json`,
            createdAt,
            updatedAt,
            JSON.stringify(payload)
          );
          importedCount += 1;
        }

        let currentImported = false;
        if (body.current_db && typeof body.current_db === "object" && body.current_db.event_info) {
          const cur = body.current_db;
          if (!Array.isArray(cur.orders)) cur.orders = [];
          if (!Array.isArray(cur.deleted_orders)) cur.deleted_orders = [];
          this.saveDb(cur);
          this.broadcastEvent("event_reset", cur);
          currentImported = true;
        }

        return jsonResponse({
          status: "ok",
          imported_archives: importedCount,
          current_imported: currentImported,
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    }

    return jsonResponse({ error: "Ruta API no encontrada" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Route all /api/* requests to the single strongly-consistent Durable Object
    if (url.pathname.startsWith("/api/")) {
      const id = env.EVENT_DO.idFromName("main");
      const stub = env.EVENT_DO.get(id);
      return stub.fetch(request);
    }

    // Serve SPA HTML routes with strict no-cache headers for iPhone/iPad Safari
    if (SPA_ROUTES.has(url.pathname)) {
      const rootUrl = new URL("/", url.origin);
      const assetResponse = await env.ASSETS.fetch(new Request(rootUrl, request));
      const headers = new Headers(assetResponse.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        headers,
      });
    }

    // Serve static files from ./public (not_found_handling: single-page-application handles fallback)
    return env.ASSETS.fetch(request);
  },
};
