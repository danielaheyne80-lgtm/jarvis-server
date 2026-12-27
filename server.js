// Jarvis API-Key-Server
// Der Gemini-Key steht NUR hier als Umgebungsvariable GEMINI_API_KEY (auf Render
// eintragen), niemals im Code und niemals in der App. Morino braucht keinen Key.
"use strict";
const http = require("http");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GEMINI_API_KEY || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const FALLBACK_MODEL = "gemini-3.5-flash-lite";
// Nur diese Modelle sind erlaubt (keine teuren Pro-Modelle über diesen Server).
const ALLOWED_MODELS = new Set([
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
]);
const MAX_BODY = 2 * 1024 * 1024; // 2 MB
const RATE_LIMIT = 30; // Anfragen pro Minute und IP
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > RATE_LIMIT;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

async function askGemini(model, system, messages, message) {
  const contents = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.text === "string")
    .slice(-20)
    .map((m) => ({
      role: m.role === "user" ? "user" : "model",
      parts: [{ text: m.text.slice(0, 20000) }],
    }));
  contents.push({ role: "user", parts: [{ text: String(message).slice(0, 50000) }] });

  const r = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) +
      ":generateContent",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: system
          ? { parts: [{ text: String(system).slice(0, 4000) }] }
          : undefined,
        contents,
      }),
    }
  );
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(
      (data.error && data.error.message) || "Gemini-Fehler " + r.status
    );
    err.status = r.status;
    throw err;
  }
  const parts =
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts;
  const text = parts ? parts.map((p) => p.text || "").join("") : "";
  if (!text) throw new Error("Leere Antwort von Gemini");
  return text;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "OPTIONS") return send(res, 204, {});

  if (req.method === "GET" && url.pathname === "/") {
    // Health-Check: zeigt nur, OB ein Key da ist – nie den Key selbst.
    return send(res, 200, {
      ok: true,
      service: "jarvis-server",
      keyConfigured: Boolean(API_KEY),
      model: DEFAULT_MODEL,
    });
  }

  if (req.method === "POST" && url.pathname === "/gemini") {
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?")
      .toString()
      .split(",")[0]
      .trim();
    if (rateLimited(ip))
      return send(res, 429, { error: "Zu viele Anfragen, kurz warten ⏳" });
    if (!API_KEY)
      return send(res, 500, {
        error: "Server hat noch keinen Key (GEMINI_API_KEY auf Render eintragen).",
      });

    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch (e) {
        return send(res, 400, { error: "Ungültiges JSON" });
      }
      if (!body.message || typeof body.message !== "string")
        return send(res, 400, { error: "message fehlt" });

      let model = ALLOWED_MODELS.has(body.model) ? body.model : DEFAULT_MODEL;
      try {
        let reply;
        try {
          reply = await askGemini(model, body.system, body.messages, body.message);
        } catch (e) {
          if (model !== FALLBACK_MODEL && (e.status === 429 || e.status >= 500)) {
            model = FALLBACK_MODEL;
            reply = await askGemini(model, body.system, body.messages, body.message);
          } else throw e;
        }
        send(res, 200, { reply, model });
      } catch (e) {
        send(res, e.status === 429 ? 429 : 502, { error: e.message });
      }
    });
    return;
  }

  send(res, 404, { error: "Nicht gefunden. POST /gemini oder GET /" });
});

server.listen(PORT, () => {
  console.log(
    "Jarvis-Server läuft auf Port " + PORT + ", Key gesetzt: " + Boolean(API_KEY)
  );
});
