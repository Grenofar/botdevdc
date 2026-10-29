"use strict";

// Rôle « Entreprise » partagé entre welcome-bot.js (son propre Client) et les
// modules du Client de modération (levels, pro). Même process : la promesse en
// cours, indexée par serveur, empêche deux clients de créer le rôle en double
// s'ils le demandent au même moment.
const ROLE_NAME = "Entreprise";
const pending = new Map();

async function ensureEntrepriseRole(guild) {
  const known = process.env.ENTREPRISE_ROLE_ID;
  if (known && guild.roles.cache.has(known)) return known;
  if (pending.has(guild.id)) return pending.get(guild.id);

  const job = (async () => {
    await guild.roles.fetch().catch(() => {});
    let role = known && guild.roles.cache.get(known);
    role ??= guild.roles.cache.find((r) => !r.managed && r.name.toLowerCase() === ROLE_NAME.toLowerCase());
    role ??= await guild.roles
      .create({ name: ROLE_NAME, colors: { primaryColor: 0xf1c40f }, hoist: true, reason: "Profil Entreprise (règlement)" })
      .catch((err) => {
        console.error("[entreprise] Impossible de créer le rôle Entreprise :", err.message);
        return null;
      });
    if (!role) return null;
    process.env.ENTREPRISE_ROLE_ID = role.id;
    return role.id;
  })().finally(() => pending.delete(guild.id));

  pending.set(guild.id, job);
  return job;
}

module.exports = { ensureEntrepriseRole };
