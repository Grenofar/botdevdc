"use strict";

// Passerelle Discord <-> Supabase : le site (sitedcdevfr) ne parle JAMAIS
// directement à l'API Discord (ça évite de dupliquer le token bot dans
// Vercel). Deux sens :
//   - push  : le bot tient à jour profiles.discord_member à chaque arrivée/
//             départ, pour que le site lise un simple booléen plutôt que de
//             questionner Discord à chaque chargement de page.
//   - pull  : pour une action ponctuelle (créer une invitation de
//             parrainage, forcer une vérification d'appartenance juste après
//             une première connexion), le site dépose une ligne dans
//             bot_gateway_requests et ce module la traite au prochain tick
//             (toutes les 3s — rapide pour rester utilisable depuis une page
//             qui attend la réponse, mais pas une vraie connexion temps réel).

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const supabaseSync = require("./supabase-sync");
const repoFlexBot = require("./repo-flex-bot");
const repoStoreBot = require("./repo-store-bot");

const POLL_MS = 3000;
const REFERRAL_CHANNEL_ID = process.env.REFERRAL_CHANNEL_ID || process.env.DISCORD_REFERRAL_CHANNEL_ID || null;
// Même liste que le site pour "qui peut créer un giveaway" — réutilisée ici
// car c'est la même personne qui doit pouvoir déclencher une annonce (déposée
// directement dans Supabase, pas depuis une page du site pour l'instant).
const ANNOUNCE_ADMIN_IDS = (process.env.GIVEAWAY_ADMIN_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

async function handleCheckMembership(guild, req) {
  const discordId = req.payload?.discordId;
  if (!discordId) return supabaseSync.failGatewayRequest(req.id, "discordId manquant");
  const member = await guild.members.fetch(discordId).catch(() => null);
  await supabaseSync.setDiscordMember(discordId, Boolean(member));
  await supabaseSync.completeGatewayRequest(req.id, { isMember: Boolean(member) });
}

async function handleCreateReferralInvite(guild, req) {
  const inviterDiscordId = req.payload?.inviterDiscordId;
  if (!inviterDiscordId) return supabaseSync.failGatewayRequest(req.id, "inviterDiscordId manquant");
  if (!REFERRAL_CHANNEL_ID) return supabaseSync.failGatewayRequest(req.id, "REFERRAL_CHANNEL_ID non configuré côté bot");

  const existing = await supabaseSync.getExistingReferralInvite(inviterDiscordId);
  if (existing) return supabaseSync.completeGatewayRequest(req.id, { url: existing.invite_url });

  const channel = await guild.channels.fetch(REFERRAL_CHANNEL_ID).catch(() => null);
  if (!channel?.isTextBased?.()) return supabaseSync.failGatewayRequest(req.id, "Salon de parrainage introuvable");

  const invite = await channel.createInvite({ maxAge: 0, maxUses: 0, unique: true, reason: `Parrainage site — ${inviterDiscordId}` }).catch((err) => {
    console.error("[passerelle] Création d'invitation :", err);
    return null;
  });
  if (!invite) return supabaseSync.failGatewayRequest(req.id, "Création d'invitation Discord impossible");

  const url = `https://discord.gg/${invite.code}`;
  await supabaseSync.recordReferralInvite(invite.code, inviterDiscordId, url, REFERRAL_CHANNEL_ID);
  await supabaseSync.completeGatewayRequest(req.id, { url });
}

async function handlePostAnnouncement(guild, req) {
  const { channelId, content, requestedBy, buttonLabel, buttonUrl } = req.payload || {};
  if (!ANNOUNCE_ADMIN_IDS.length || !ANNOUNCE_ADMIN_IDS.includes(requestedBy)) {
    return supabaseSync.failGatewayRequest(req.id, "requestedBy non autorisé");
  }
  if (!channelId || !content) return supabaseSync.failGatewayRequest(req.id, "channelId/content manquant");

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return supabaseSync.failGatewayRequest(req.id, "Salon introuvable");

  const components =
    buttonLabel && buttonUrl
      ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel(buttonLabel).setURL(buttonUrl).setStyle(ButtonStyle.Link))]
      : [];
  const message = await channel.send({ content, components, allowedMentions: { parse: ["everyone"] } }).catch((err) => {
    console.error("[passerelle] Envoi annonce :", err);
    return null;
  });
  if (!message) return supabaseSync.failGatewayRequest(req.id, "Envoi impossible");
  await supabaseSync.completeGatewayRequest(req.id, { messageId: message.id });
}

async function handleDeleteRepo(req) {
  const { kind, key, requestedBy } = req.payload || {};
  if (!kind || !key || !requestedBy) return supabaseSync.failGatewayRequest(req.id, "kind/key/requestedBy manquant");
  const bot = kind === "store" ? repoStoreBot : kind === "flex" ? repoFlexBot : null;
  if (!bot) return supabaseSync.failGatewayRequest(req.id, "kind invalide");

  const ok = bot.deleteEntry(key, requestedBy);
  if (!ok) return supabaseSync.failGatewayRequest(req.id, "Repo introuvable ou pas le tien");
  await supabaseSync.completeGatewayRequest(req.id, { deleted: true });
}

async function tick(guild) {
  for (const req of await supabaseSync.listPendingGatewayRequests("check_membership")) {
    await handleCheckMembership(guild, req).catch((err) => console.error("[passerelle] check_membership :", err));
  }
  for (const req of await supabaseSync.listPendingGatewayRequests("create_referral_invite")) {
    await handleCreateReferralInvite(guild, req).catch((err) => console.error("[passerelle] create_referral_invite :", err));
  }
  for (const req of await supabaseSync.listPendingGatewayRequests("post_announcement")) {
    await handlePostAnnouncement(guild, req).catch((err) => console.error("[passerelle] post_announcement :", err));
  }
  for (const req of await supabaseSync.listPendingGatewayRequests("delete_repo")) {
    await handleDeleteRepo(req).catch((err) => console.error("[passerelle] delete_repo :", err));
  }
}

async function resyncAllMembership(guild) {
  const discordIds = await supabaseSync.listAllProfileDiscordIds();
  for (const discordId of discordIds) {
    const member = await guild.members.fetch(discordId).catch(() => null);
    await supabaseSync.setDiscordMember(discordId, Boolean(member));
  }
  if (discordIds.length) console.log(`[passerelle] Resynchro appartenance : ${discordIds.length} profil(s) vérifié(s).`);
}

function startGatewayBot(modBot) {
  if (!modBot?.client) return;
  if (!supabaseSync.isEnabled()) {
    console.log("[passerelle] SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY absents — passerelle site inactive.");
    return;
  }
  const client = modBot.client;

  client.once("clientReady", () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    resyncAllMembership(guild).catch((err) => console.error("[passerelle] resyncAllMembership :", err));
    setInterval(() => tick(guild).catch((err) => console.error("[passerelle] tick :", err)), POLL_MS);
    console.log("[passerelle] Pont site <-> Discord démarré.");
  });

  client.on("guildMemberAdd", (member) => {
    supabaseSync.setDiscordMember(member.id, true).catch(() => {});
    supabaseSync.logActivity("member_join", { discordId: member.id, username: member.user.username }).catch(() => {});
  });
  client.on("guildMemberRemove", (member) => {
    supabaseSync.setDiscordMember(member.id, false).catch(() => {});
  });
}

module.exports = { startGatewayBot };
