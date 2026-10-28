"use strict";

// Parrainage : un lien généré depuis le site (voir sitedcdevfr/app/api/referral)
// est une invitation Discord normale, créée par le bot sur REFERRAL_CHANNEL_ID
// et enregistrée dans Supabase (table referral_invites, code -> inviteur).
// Quand quelqu'un rejoint via ce lien, on verse REFERRAL_XP_REWARD au parrain.
//
// Discord ne dit jamais directement "cette personne a utilisé l'invitation X" :
// la seule façon de le savoir est de garder un cache local des `uses` de chaque
// invitation et de le comparer à chaque arrivée (guildMemberAdd) pour repérer
// laquelle a augmenté — le pattern standard discord.js pour ça. Partage le
// Client de moderation-bot.js (Administrator -> peut lire/créer des invitations).

const supabaseSync = require("./supabase-sync");
const { awardReferral } = require("./levels-bot");

const REFERRAL_XP_REWARD = Math.max(0, parseInt(process.env.REFERRAL_XP_REWARD, 10) || 200);

let inviteUses = new Map(); // code -> uses, un seul serveur donc pas besoin de l'indexer par guildId

async function cacheInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    inviteUses = new Map(invites.map((inv) => [inv.code, inv.uses ?? 0]));
  } catch (err) {
    console.error("[parrainage] Impossible de lister les invitations :", err);
  }
}

function startReferralBot(modBot) {
  if (!modBot?.client) return;
  const client = modBot.client;

  client.once("clientReady", async () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    await cacheInvites(guild);
    console.log("[parrainage] Suivi des invitations démarré.");
  });

  client.on("inviteCreate", (invite) => {
    inviteUses.set(invite.code, invite.uses ?? 0);
  });

  client.on("inviteDelete", (invite) => {
    inviteUses.delete(invite.code);
  });

  client.on("guildMemberAdd", async (member) => {
    try {
      if (member.user.bot) return;
      const before = inviteUses;
      const invites = await member.guild.invites.fetch().catch(() => null);
      if (!invites) return;

      const after = new Map(invites.map((inv) => [inv.code, inv.uses ?? 0]));
      const usedCode = [...after.entries()].find(([code, uses]) => uses > (before.get(code) ?? 0))?.[0];
      inviteUses = after;
      if (!usedCode) return;

      const inviterDiscordId = await supabaseSync.getReferralInviter(usedCode);
      if (!inviterDiscordId || inviterDiscordId === member.id) return; // pas de lien de parrainage connu, ou auto-parrainage

      const firstTime = await supabaseSync.recordReferralReward(usedCode, member.id, inviterDiscordId, REFERRAL_XP_REWARD);
      if (!firstTime) return; // déjà récompensé pour ce membre (contrainte unique côté DB)

      await awardReferral(inviterDiscordId);
      console.log(`[parrainage] ${inviterDiscordId} parraine ${member.id} (code ${usedCode}) -> +${REFERRAL_XP_REWARD} XP.`);
    } catch (err) {
      console.error("[parrainage] guildMemberAdd :", err);
    }
  });
}

module.exports = { startReferralBot };
