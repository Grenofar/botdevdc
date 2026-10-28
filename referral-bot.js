"use strict";

// Parrainage : un lien généré depuis le site OU depuis le panneau Discord
// ci-dessous est une invitation Discord normale, créée sur REFERRAL_CHANNEL_ID
// et enregistrée dans Supabase (table referral_invites, code -> inviteur).
// Quand quelqu'un rejoint via ce lien, on verse REFERRAL_XP_REWARD au parrain
// et on l'annonce avec les stats du parrain (niveau, repos flex/store).
//
// Discord ne dit jamais directement "cette personne a utilisé l'invitation X" :
// la seule façon de le savoir est de garder un cache local des `uses` de chaque
// invitation et de le comparer à chaque arrivée (guildMemberAdd) pour repérer
// laquelle a augmenté — le pattern standard discord.js pour ça. Partage le
// Client de moderation-bot.js (Administrator -> peut lire/créer des invitations).

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } = require("discord.js");
const { loadJSON, saveJSON } = require("./store");
const supabaseSync = require("./supabase-sync");
const { awardReferral, getUserSummary } = require("./levels-bot");
const { getOrCreateReferralInvite, REFERRAL_CHANNEL_ID } = require("./referral-helpers");

const REFERRAL_XP_REWARD = Math.max(0, parseInt(process.env.REFERRAL_XP_REWARD, 10) || 200);
const GENERATE_BUTTON_ID = "referral_generate";
const STATE_FILE = "referral-state.json";
const SITE_URL = process.env.SITE_URL || "https://devfrance.vercel.app";

let inviteUses = new Map(); // code -> uses, un seul serveur donc pas besoin de l'indexer par guildId

async function cacheInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    inviteUses = new Map(invites.map((inv) => [inv.code, inv.uses ?? 0]));
  } catch (err) {
    console.error("[parrainage] Impossible de lister les invitations :", err);
  }
}

function buildPanelEmbed() {
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🤝 Programme de parrainage")
    .setDescription(
      `Invite des développeurs sur le serveur ! Clique sur **Générer mon lien**, partage-le, ` +
        `et dès qu'un nouveau membre rejoint grâce à toi, tu gagnes **${REFERRAL_XP_REWARD} XP**.\n\n` +
        `Tu peux aussi gérer ton lien et voir ton niveau depuis le site.`
    );
}

async function ensureReferralPanel(guild) {
  if (!REFERRAL_CHANNEL_ID) return;
  const channel = await guild.channels.fetch(REFERRAL_CHANNEL_ID).catch((err) => {
    console.error(`[parrainage] Salon ${REFERRAL_CHANNEL_ID} introuvable :`, err);
    return null;
  });
  if (!channel?.isTextBased?.()) return;

  const state = loadJSON(STATE_FILE, { panelMessageId: null });
  const payload = {
    embeds: [buildPanelEmbed()],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(GENERATE_BUTTON_ID).setLabel("Générer mon lien").setEmoji("🔗").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setLabel("Se connecter sur le site").setEmoji("🌐").setURL(SITE_URL).setStyle(ButtonStyle.Link)
      ),
    ],
  };

  if (state.panelMessageId) {
    const existing = await channel.messages.fetch(state.panelMessageId).catch(() => null);
    if (existing) {
      await existing.edit(payload).catch((err) => console.error("[parrainage] Édition du panneau impossible :", err));
      return;
    }
  }
  const sent = await channel.send(payload).catch((err) => {
    console.error("[parrainage] Envoi du panneau impossible :", err);
    return null;
  });
  if (sent) saveJSON(STATE_FILE, { panelMessageId: sent.id });
}

async function announceReferralJoin(guild, newMember, inviterDiscordId) {
  if (!REFERRAL_CHANNEL_ID) return;
  const channel = await guild.channels.fetch(REFERRAL_CHANNEL_ID).catch(() => null);
  if (!channel?.isTextBased?.()) return;

  const inviterMember = await guild.members.fetch(inviterDiscordId).catch(() => null);
  const summary = getUserSummary(inviterDiscordId);
  const repoCounts = await supabaseSync.countReposByUser(inviterDiscordId);

  const embed = new EmbedBuilder()
    .setColor(0x3ba55d)
    .setAuthor({ name: inviterMember?.displayName || "Un membre", iconURL: inviterMember?.displayAvatarURL() })
    .setDescription(
      `👋 **${newMember.user.username}** vient de rejoindre, invité(e) par **${inviterMember?.displayName || inviterDiscordId}** !\n\n` +
        `🏅 Niveau **${summary.level}** (${summary.xp} XP) · 💻 ${repoCounts.flex} repo-flex · 🗂️ ${repoCounts.store} repo-store\n\n` +
        `🎉 +${REFERRAL_XP_REWARD} XP pour <@${inviterDiscordId}> !`
    );
  await channel.send({ embeds: [embed], allowedMentions: { users: [inviterDiscordId] } }).catch(() => {});
}

function startReferralBot(modBot) {
  if (!modBot?.client) return;
  const client = modBot.client;

  client.once("clientReady", async () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    await cacheInvites(guild);
    await ensureReferralPanel(guild);
    console.log("[parrainage] Suivi des invitations démarré.");
  });

  client.on("inviteCreate", (invite) => {
    inviteUses.set(invite.code, invite.uses ?? 0);
  });

  client.on("inviteDelete", (invite) => {
    inviteUses.delete(invite.code);
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isButton() || interaction.customId !== GENERATE_BUTTON_ID) return;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await getOrCreateReferralInvite(interaction.guild, interaction.user.id);
      await interaction.editReply(
        result.error
          ? `❌ ${result.error}`
          : `🔗 Ton lien : ${result.url}\nPartage-le — tu gagnes **${REFERRAL_XP_REWARD} XP** par nouveau membre qui rejoint grâce à toi.`
      );
    } catch (err) {
      console.error("[parrainage] interactionCreate :", err);
    }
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
      announceReferralJoin(member.guild, member, inviterDiscordId).catch((err) => console.error("[parrainage] annonce :", err));
      console.log(`[parrainage] ${inviterDiscordId} parraine ${member.id} (code ${usedCode}) -> +${REFERRAL_XP_REWARD} XP.`);
    } catch (err) {
      console.error("[parrainage] guildMemberAdd :", err);
    }
  });
}

module.exports = { startReferralBot };
