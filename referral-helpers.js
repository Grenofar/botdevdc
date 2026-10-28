"use strict";

// Logique de création d'invitation de parrainage, partagée entre le bouton
// Discord direct (referral-bot.js) et la passerelle déclenchée par le site
// (gateway-bot.js) — un seul endroit qui décide comment une invitation est
// créée/réutilisée, pas deux copies qui pourraient dériver.

const supabaseSync = require("./supabase-sync");

const REFERRAL_CHANNEL_ID = process.env.REFERRAL_CHANNEL_ID || process.env.DISCORD_REFERRAL_CHANNEL_ID || null;

/** Renvoie { url } ou { error }. Réutilise l'invitation existante plutôt que d'en créer une nouvelle à chaque appel. */
async function getOrCreateReferralInvite(guild, inviterDiscordId) {
  if (!REFERRAL_CHANNEL_ID) return { error: "REFERRAL_CHANNEL_ID non configuré côté bot" };

  const existing = await supabaseSync.getExistingReferralInvite(inviterDiscordId);
  if (existing) return { url: existing.invite_url };

  const channel = await guild.channels.fetch(REFERRAL_CHANNEL_ID).catch(() => null);
  if (!channel?.isTextBased?.()) return { error: "Salon de parrainage introuvable" };

  const invite = await channel
    .createInvite({ maxAge: 0, maxUses: 0, unique: true, reason: `Parrainage — ${inviterDiscordId}` })
    .catch((err) => {
      console.error("[parrainage] Création d'invitation :", err);
      return null;
    });
  if (!invite) return { error: "Création d'invitation Discord impossible" };

  const url = `https://discord.gg/${invite.code}`;
  await supabaseSync.recordReferralInvite(invite.code, inviterDiscordId, url, REFERRAL_CHANNEL_ID);
  return { url };
}

module.exports = { getOrCreateReferralInvite, REFERRAL_CHANNEL_ID };
