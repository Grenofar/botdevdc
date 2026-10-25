"use strict";

// Appel Gemini avec bascule automatique : si un modèle n'a plus de quota (429), est surchargé (503/5xx),
// introuvable (404), ou ne répond pas à temps, on passe au modèle suivant de la liste.
// Un modèle en échec est mis « au repos » un moment (QUOTA_COOLDOWN_MS) pour ne pas être réessayé à chaque message.
//
// Liste par défaut : modèles à palier GRATUIT de l'API Gemini (ai.google.dev/pricing). Surchargeable avec
// GEMINI_FALLBACK_MODELS="modele1,modele2,..." (ordre = priorité). Un modèle qui n'existe plus est simplement sauté.

const DEFAULT_FREE_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

const QUOTA_COOLDOWN_MS = 10 * 60 * 1000; // 429 : quota épuisé, on laisse le modèle tranquille
const ERROR_COOLDOWN_MS = 60 * 1000; // 5xx / timeout
const MISSING_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 404 : modèle inexistant

const unavailableUntil = new Map(); // modèle -> timestamp

function fallbackList() {
  const raw = process.env.GEMINI_FALLBACK_MODELS || process.env["GEMINI-FALLBACK-MODELS"];
  const list = raw ? raw.split(",").map((m) => m.trim()).filter(Boolean) : DEFAULT_FREE_MODELS;
  return list;
}

// Modèle voulu en premier, puis la liste de secours (sans doublon).
function modelChain(preferred) {
  return [...new Set([preferred, ...fallbackList()].filter(Boolean))];
}

/**
 * @param {{ apiKey: string, body: object, models: string[], timeoutMs?: number, tag?: string }} opts
 * @returns {Promise<{ data: any, model: string }>}
 */
async function generateWithFallback({ apiKey, body, models, timeoutMs = 25_000, tag = "gemini" }) {
  const now = Date.now();
  const ready = models.filter((m) => (unavailableUntil.get(m) ?? 0) <= now);
  // Si tout est « au repos », on retente quand même tout dans l'ordre plutôt que d'échouer d'office.
  const order = ready.length ? ready : models;
  let lastErr = null;

  for (const model of order) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const data = await res.json();
        if (!data?.candidates?.[0]?.content?.parts?.[0]?.text) {
          lastErr = new Error(`Réponse ${model} vide`);
          continue; // réponse bloquée/vide : on tente le modèle suivant
        }
        unavailableUntil.delete(model);
        return { data, model };
      }
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      lastErr = new Error(`Gemini ${res.status} (${model}) : ${detail}`);
      if (res.status === 429) unavailableUntil.set(model, Date.now() + QUOTA_COOLDOWN_MS);
      else if (res.status === 404) unavailableUntil.set(model, Date.now() + MISSING_COOLDOWN_MS);
      else if (res.status >= 500) unavailableUntil.set(model, Date.now() + ERROR_COOLDOWN_MS);
      // 400/403 : souvent propre au modèle (option non gérée) -> on essaie le suivant sans le mettre au repos
      console.warn(`[${tag}] ${model} indisponible (${res.status}), bascule sur le modèle suivant.`);
    } catch (err) {
      lastErr = err;
      unavailableUntil.set(model, Date.now() + ERROR_COOLDOWN_MS);
      console.warn(`[${tag}] ${model} injoignable (${err.name === "TimeoutError" ? "délai dépassé" : err.message}), modèle suivant.`);
    }
  }
  throw lastErr ?? new Error("Gemini indisponible");
}

module.exports = { generateWithFallback, modelChain, DEFAULT_FREE_MODELS };
