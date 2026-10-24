"use strict";

// Lit une variable d'environnement sous plusieurs noms possibles — et, pour
// chacun, sa variante avec tirets (EVENT_CHANNEL_ID <-> EVENT-CHANNEL-ID),
// fréquente quand on saisit les variables dans un panneau d'hébergement.
function envAny(...names) {
  for (const name of names) {
    for (const variant of [name, name.replace(/_/g, "-")]) {
      const value = process.env[variant];
      if (value && value.trim()) return value.trim();
    }
  }
  return null;
}

// Comme requireEnv (env.js) : lève une erreur si aucune variante n'existe,
// pour que le bot concerné se désactive seul sans faire tomber le process.
function requireAny(...names) {
  const value = envAny(...names);
  if (!value) {
    throw new Error(`Variable d'environnement manquante : ${names[0]}${names.length > 1 ? ` (ou ${names.slice(1).join(", ")})` : ""}`);
  }
  return value;
}

module.exports = { envAny, requireAny };
