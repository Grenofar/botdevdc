"use strict";

// Giveaways créés depuis le site (dashboard, réservé à GIVEAWAY_ADMIN_IDS),
// postés et gérés entièrement côté Discord ici. Contrairement au reste du
// projet, Supabase (table `giveaways`/`giveaway_entries`) est la SOURCE DE
// VÉRITÉ, pas un miroir — comme `site_submissions`, parce que la création
// vient du site, pas d'une activité Discord. Pas de data/*.json : rien à
// perdre si ce module est désactivé (SUPABASE_URL absent), il ne fait juste
// rien plutôt que de dégrader un historique local.

const { randomInt } = require("crypto");
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } = require("discord.js");
const supabaseSync = require("./supabase-sync");

const ENTER_PREFIX = "giveaway_enter:";
const POLL_MS = 5000;
const CHECK_DUE_MS = 60 * 1000;

const ADMIN_IDS = (process.env.GIVEAWAY_ADMIN_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function buildEmbed(giveaway, { ended = false, winners = [] } = {}) {
  const embed = new EmbedBuilder()
    .setColor(ended ? 0x95a5a6 : 0x5865f2)
    .setTitle(`🎉 ${giveaway.title}`)
    .addFields(
      { name: "Lot", value: giveaway.prize },
      { name: "Gagnant(s)", value: String(giveaway.winner_count), inline: true },
      { name: "Fin", value: `<t:${Math.floor(new Date(giveaway.ends_at).getTime() / 1000)}:R>`, inline: true }
    );
  if (ended) {
    embed.setDescription(
      winners.length ? `Terminé ! Félicitations ${winners.map((id) => `<@${id}>`).join(", ")} 🎊` : "Terminé — personne n'a participé."
    );
  } else {
    embed.setDescription("Clique sur **Participer** pour tenter ta chance !");
  }
  return embed;
}

async function postGiveaway(guild, giveaway) {
  // Liste vide = personne : un giveaway est refusé plutôt que posté sans contrôle.
  if (!ADMIN_IDS.includes(giveaway.creator_discord_id)) {
    return supabaseSync.cancelGiveaway(giveaway.id, "Créateur non autorisé");
  }
  const channel = await guild.channels.fetch(giveaway.channel_id).catch(() => null);
  if (!channel?.isTextBased?.()) return supabaseSync.cancelGiveaway(giveaway.id, "Salon introuvable");

  const message = await channel
    .send({
      embeds: [buildEmbed(giveaway)],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`${ENTER_PREFIX}${giveaway.id}`).setLabel("Participer").setEmoji("🎉").setStyle(ButtonStyle.Primary)
        ),
      ],
    })
    .catch((err) => {
      console.error("[giveaway] Envoi impossible :", err);
      return null;
    });
  if (!message) return supabaseSync.cancelGiveaway(giveaway.id, "Envoi du message impossible");

  await supabaseSync.activateGiveaway(giveaway.id, message.id);
}

function pickWinners(entries, count) {
  const pool = [...entries];
  const winners = [];
  while (pool.length && winners.length < count) {
    winners.push(pool.splice(randomInt(pool.length), 1)[0]);
  }
  return winners;
}

async function finishGiveaway(guild, giveaway) {
  const entries = await supabaseSync.listGiveawayEntries(giveaway.id);
  const winners = pickWinners(entries, giveaway.winner_count);

  const channel = await guild.channels.fetch(giveaway.channel_id).catch(() => null);
  if (channel?.isTextBased?.()) {
    const message = giveaway.message_id ? await channel.messages.fetch(giveaway.message_id).catch(() => null) : null;
    const payload = { embeds: [buildEmbed(giveaway, { ended: true, winners })], components: [] };
    if (message) await message.edit(payload).catch(() => {});
    if (winners.length) {
      await channel
        .send({ content: `🎉 Félicitations ${winners.map((id) => `<@${id}>`).join(", ")} — tu remportes **${giveaway.prize}** !`, allowedMentions: { users: winners } })
        .catch(() => {});
    }
  }
  await supabaseSync.finishGiveaway(giveaway.id, winners);
}

function startGiveawayBot(modBot) {
  if (!modBot?.client) return;
  if (!supabaseSync.isEnabled()) {
    console.log("[giveaway] SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY absents — giveaways inactifs.");
    return;
  }
  const client = modBot.client;

  client.once("clientReady", () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;

    setInterval(async () => {
      for (const giveaway of await supabaseSync.listPendingGiveaways()) {
        await postGiveaway(guild, giveaway).catch((err) => console.error("[giveaway] postGiveaway :", err));
      }
    }, POLL_MS);

    setInterval(async () => {
      for (const giveaway of await supabaseSync.listDueGiveaways()) {
        await finishGiveaway(guild, giveaway).catch((err) => console.error("[giveaway] finishGiveaway :", err));
      }
    }, CHECK_DUE_MS);

    console.log("[giveaway] Système de giveaways démarré.");
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isButton() || !interaction.customId.startsWith(ENTER_PREFIX)) return;
    try {
      const giveawayId = interaction.customId.slice(ENTER_PREFIX.length);
      const first = await supabaseSync.recordGiveawayEntry(giveawayId, interaction.user.id);
      await interaction.reply({
        content: first ? "Participation enregistrée, bonne chance ! 🍀" : "Tu participes déjà à ce giveaway 🎉",
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      console.error("[giveaway] interactionCreate :", err);
    }
  });
}

module.exports = { startGiveawayBot };
