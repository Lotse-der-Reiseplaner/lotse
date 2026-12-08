// =====================================================================
// Lotse-Vermittler (Cloudflare Worker)
//
// Aufgaben:
//   1. /chat  – leitet Gespräche an die Claude API weiter. Der Claude-Schlüssel
//               bleibt hier geheim und steht nie im Seitencode.
//   2. /plan  – speichert den Reiseplan, damit Handy und Laptop denselben Stand haben.
//   3. /gespraeche?reise=… – speichert die Gespräche mit Lotse je Reise, ebenfalls für alle Geräte.
//   4. /sicherungen – frühere Stände der Reisen (Datensicherung). Höchstens alle 15 Minuten
//               ein Stand, die letzten 20 bleiben, jeder höchstens 60 Tage.
//
// Einstellungen im Cloudflare-Dashboard (Worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY  (Secret)  dein Claude-API-Schlüssel
//   LOTSE_PASSWORT     (Secret)  ein Passwort, das du dir ausdenkst
//   LOTSE_MODELL       (Text, optional)  z. B. claude-sonnet-5-5; Standard: claude-haiku-5-5
// Bindung (Worker → Settings → Bindings → KV namespace):
//   LOTSE_KV           dein KV-Speicher „lotse“
// =====================================================================

const ERLAUBTE_SEITEN = [
  "https://lotse-der-reiseplaner.github.io"
];

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ERLAUBTE_SEITEN.includes(origin) ? origin : ERLAUBTE_SEITEN[0],
      "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Lotse-Passwort",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(req.url);

    // Einfacher Test im Browser: Adresse des Workers öffnen
    if (url.pathname === "/" && req.method === "GET") {
      return json({
        lotse: "Vermittler läuft",
        claude_schluessel: !!env.ANTHROPIC_API_KEY,
        passwort_gesetzt: !!env.LOTSE_PASSWORT,
        speicher_verbunden: !!env.LOTSE_KV
      });
    }

    // Alles andere nur mit Passwort
    if (!env.LOTSE_PASSWORT || req.headers.get("X-Lotse-Passwort") !== env.LOTSE_PASSWORT) {
      return json({ error: "Falsches Passwort" }, 401);
    }

    // ---- Gespräche je Reise speichern / laden ----
    if (url.pathname === "/gespraeche") {
      if (!env.LOTSE_KV) return json({ error: "Speicher LOTSE_KV ist nicht verbunden" }, 500);
      const reise = (url.searchParams.get("reise") || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
      if (!reise) return json({ error: "Reise fehlt" }, 400);
      if (req.method === "GET") {
        const g = await env.LOTSE_KV.get("gespraeche:" + reise);
        return new Response(g || "null", { headers: { ...cors, "Content-Type": "application/json" } });
      }
      if (req.method === "PUT") {
        const body = await req.text();
        if (body.length > 900000) return json({ error: "Gespräche sind zu groß" }, 413);
        try { JSON.parse(body); } catch (e) { return json({ error: "Ungültige Daten" }, 400); }
        await env.LOTSE_KV.put("gespraeche:" + reise, body);
        return json({ ok: true });
      }
    }

    // ---- Reiseplan speichern / laden ----
    if (url.pathname === "/plan") {
      if (!env.LOTSE_KV) return json({ error: "Speicher LOTSE_KV ist nicht verbunden" }, 500);
      if (req.method === "GET") {
        const plan = await env.LOTSE_KV.get("plan");
        return new Response(plan || "null", { headers: { ...cors, "Content-Type": "application/json" } });
      }
      if (req.method === "PUT") {
        const body = await req.text();
        if (body.length > 500000) return json({ error: "Plan ist zu groß" }, 413);
        try { JSON.parse(body); } catch (e) { return json({ error: "Kein gültiger Plan" }, 400); }
        // Datensicherung: den bisherigen Stand aufheben, bevor er überschrieben wird
        try {
          const alt = await env.LOTSE_KV.get("plan");
          if (alt && alt !== body) await sichern(env, alt, false);
        } catch (e) { /* Sicherung darf das Speichern nie verhindern */ }
        await env.LOTSE_KV.put("plan", body);
        return json({ ok: true });
      }
    }

    // ---- Datensicherung: Liste und einzelner Stand ----
    if (url.pathname === "/sicherungen" && req.method === "GET") {
      if (!env.LOTSE_KV) return json({ error: "Speicher LOTSE_KV ist nicht verbunden" }, 500);
      const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
      if (id) {
        const s = await env.LOTSE_KV.get("sicherung:" + id);
        return s ? new Response(s, { headers: { ...cors, "Content-Type": "application/json" } }) : json({ error: "Diesen Stand gibt es nicht mehr" }, 404);
      }
      const liste = JSON.parse((await env.LOTSE_KV.get("sicherungen")) || "[]");
      return json({ sicherungen: liste });
    }
    // Den jetzigen Stand sofort sichern (z. B. bevor ein alter Stand zurückgeholt wird)
    if (url.pathname === "/sicherungen" && req.method === "POST") {
      if (!env.LOTSE_KV) return json({ error: "Speicher LOTSE_KV ist nicht verbunden" }, 500);
      const jetzt = await env.LOTSE_KV.get("plan");
      if (jetzt) await sichern(env, jetzt, true);
      return json({ ok: true });
    }

    // ---- Gespräch mit Claude ----
    if (url.pathname === "/chat" && req.method === "POST") {
      if (!env.ANTHROPIC_API_KEY) return json({ error: "ANTHROPIC_API_KEY fehlt im Worker" }, 500);
      let b;
      try { b = await req.json(); } catch (e) { return json({ error: "Ungültige Anfrage" }, 400); }
      if (!Array.isArray(b.messages) || !b.messages.length) return json({ error: "Keine Nachricht" }, 400);
      if (b.messages.length > 80) return json({ error: "Gespräch zu lang, bitte neu beginnen" }, 413);

      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: env.LOTSE_MODELL || "claude-haiku-5-5",
          max_tokens: Math.min(Math.max(parseInt(b.max_tokens) || 1500, 256), 4000), // Deckel gegen hohe Kosten; eine neue Reise anlegen braucht mehr
          system: b.system,
          tools: b.tools,
          messages: b.messages        // Lotse kürzt den Verlauf selbst
        })
      });
      return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
    }

    return json({ error: "Unbekannte Adresse" }, 404);
  }
};

// Einen Stand aufheben. Ohne „sofort“ höchstens alle 15 Minuten, damit der Speicher
// (gratis: 1000 Schreibvorgänge am Tag) nicht volläuft.
async function sichern(env, body, sofort) {
  const liste = JSON.parse((await env.LOTSE_KV.get("sicherungen")) || "[]");
  const jetzt = Date.now();
  if (!sofort && liste.length && jetzt - liste[0].t < 15 * 60 * 1000) return;
  let reisen = [];
  try {
    const d = JSON.parse(body);
    const trips = Array.isArray(d.trips) ? d.trips : (d.days ? [d] : []);
    reisen = trips.map(t => ({
      id: t.id || "", titel: (t.title || "Reise").slice(0, 60),
      tage: (t.days || []).length, orte: (t.places || []).length
    }));
  } catch (e) {}
  let n = jetzt; while (liste.some(x => x.id === String(n))) n++;
  const id = String(n);
  await env.LOTSE_KV.put("sicherung:" + id, body, { expirationTtl: 60 * 24 * 3600 });
  liste.unshift({ id, t: jetzt, reisen });
  const weg = liste.splice(20);
  for (const w of weg) { try { await env.LOTSE_KV.delete("sicherung:" + w.id); } catch (e) {} }
  await env.LOTSE_KV.put("sicherungen", JSON.stringify(liste));
}
