"use strict";

const {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");

const VERIFY_BUTTON_ID = "welcome_verify";
const RULES_TITLE = "📜 Règlement du serveur";
const BRAND_COLOR = 0x5865f2;
const ANNOUNCED_FILE = "welcome-announced.json";
const STATE_FILE = "welcome-state.json";
const ANNOUNCE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function startWelcomeBot() {
  let discordToken, welcomeChannelId, verifiedRoleId, arrivalChannelId;
  try {
    discordToken = requireEnv("WELCOME_DISCORD_TOKEN");
    welcomeChannelId = requireEnv("WELCOME_CHANNEL_ID");
    verifiedRoleId = requireEnv("WELCOME_VERIFIED_ROLE_ID");
    arrivalChannelId = requireEnv("WELCOME_ARRIVAL_CHANNEL_ID");
  } catch (err) {
    console.error(`[bienvenue] ${err.message} — bot de bienvenue désactivé.`);
    return;
  }

  // Anti-spam : au plus 1 message d'arrivée par jour par personne, pour
  // éviter qu'un leave/rejoin répété (volontaire ou via un raid) ne spam le
  // salon d'arrivée. Map userId -> timestamp du dernier message envoyé,
  // persistée pour survivre à un redémarrage.
  const lastAnnouncedByUser = new Map(Object.entries(loadJSON(ANNOUNCED_FILE, {})));
  function persistAnnounced() {
    saveJSON(ANNOUNCED_FILE, Object.fromEntries(lastAnnouncedByUser));
  }

  // Retient l'ID du message de règles plutôt que de le rechercher parmi
  // les derniers messages à chaque redémarrage.
  const welcomeState = loadJSON(STATE_FILE, { rulesMessageId: null });
  function persistWelcomeState() {
    saveJSON(STATE_FILE, welcomeState);
  }

  function buildRulesMessage(guild) {
    const iconURL = guild.iconURL({ size: 256 }) ?? undefined;

    const embed = new EmbedBuilder()
      .setColor(BRAND_COLOR)
      .setTitle(RULES_TITLE)
      .setDescription(
        `Bienvenue sur **${guild.name}**. Ce serveur est géré avec sérieux — merci de prendre ` +
          "un instant pour lire ce qui suit avant d'accéder au reste des salons."
      )
      .addFields(
        {
          name: "📋 Règles de conduite",
          value:
            "• Reste respectueux — pas d'insultes, de harcèlement ni de propos haineux.\n" +
            "• Pas d'abus des bots (spam de commandes, contournement des limites).\n" +
            "• Respecte les [conditions d'utilisation de Discord](https://discord.com/terms).",
        },
        {
          name: "🛡️ Modération automatisée",
          value:
            "Une IA surveille les messages du serveur en continu. 1ʳᵉ infraction = avertissement " +
            "en message privé, 2ᵉ = bannissement automatique.",
        },
        {
          name: "🚨 Protection anti-raid",
          value:
            "En cas de vague d'arrivées suspecte, le serveur se verrouille temporairement " +
            "(vérification renforcée, invitations et messages privés coupés) et les comptes les " +
            "plus suspects sont sanctionnés automatiquement.",
        }
      )
      .setFooter({ text: `${guild.name} · Règlement officiel`, iconURL })
      .setTimestamp();

    if (iconURL) embed.setThumbnail(iconURL);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(VERIFY_BUTTON_ID)
        .setLabel("J'accepte les règles")
        .setEmoji("✅")
        .setStyle(ButtonStyle.Success)
    );
    return { embeds: [embed], components: [row] };
  }

  async function ensureRulesPosted(channel) {
    if (welcomeState.rulesMessageId) {
      const existing = await channel.messages.fetch(welcomeState.rulesMessageId).catch(() => null);
      if (existing) return;
    }
    const sent = await channel.send(buildRulesMessage(channel.guild)).catch((err) => {
      console.error("[bienvenue] Impossible de poster les règles automatiquement :", err);
      return null;
    });
    if (sent) {
      welcomeState.rulesMessageId = sent.id;
      persistWelcomeState();
    }
  }

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  });

  client.once("clientReady", async () => {
    console.log(`[bienvenue] Connecté en tant que ${client.user.tag}`);

    const channel =
      client.channels.cache.get(welcomeChannelId) ??
      (await client.channels.fetch(welcomeChannelId).catch(() => null));
    if (channel) {
      await ensureRulesPosted(channel);
    } else {
      console.error(`[bienvenue] Salon WELCOME_CHANNEL_ID (${welcomeChannelId}) introuvable.`);
    }
  });

  client.on("guildMemberAdd", async (member) => {
    const channel = member.guild.channels.cache.get(arrivalChannelId);
    if (!channel) return;

    const now = Date.now();
    const lastAnnounced = lastAnnouncedByUser.get(member.id);
    if (lastAnnounced && now - lastAnnounced < ANNOUNCE_COOLDOWN_MS) return;
    lastAnnouncedByUser.set(member.id, now);
    persistAnnounced();

    const guildIconURL = member.guild.iconURL({ size: 256 }) ?? undefined;

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setAuthor({ name: `@${member.user.username}`, iconURL: member.displayAvatarURL({ size: 256 }) })
      .setThumbnail(member.displayAvatarURL({ size: 256 }))
      .setTitle("👋 Nouvelle arrivée sur le serveur")
      .setDescription(
        `Bienvenue ${member} !\n\n` +
          `Direction <#${welcomeChannelId}> pour accepter les règles et débloquer le rôle Membre ` +
          "(accès à tous les salons publics du serveur).\n\n" +
          "Profite bien de ton séjour ! 🎉"
      )
      .addFields({ name: "Membre n°", value: `${member.guild.memberCount}`, inline: true })
      .setFooter({ text: member.guild.name, iconURL: guildIconURL })
      .setTimestamp();

    await channel.send({ embeds: [embed] }).catch((err) => {
      console.error("[bienvenue] Échec de l'envoi dans le salon d'arrivée :", err);
    });
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isButton() || interaction.customId !== VERIFY_BUTTON_ID) return;

    try {
      if (interaction.member.roles.cache.has(verifiedRoleId)) {
        await interaction.reply({ content: "Tu as déjà le rôle Membre.", ephemeral: true });
        return;
      }

      await interaction.member.roles.add(verifiedRoleId);

      const chatChannelId = process.env.CHANNEL_ID;
      const chatChannelMention = chatChannelId ? `<#${chatChannelId}>` : "#salon-avec-bot";
      await interaction.reply({
        content:
          `✅ Rôle Membre attribué, bienvenue sur le serveur !\n` +
          `Tu peux essayer notre bot IA dans ${chatChannelMention}.`,
        ephemeral: true,
      });
    } catch (err) {
      console.error("[bienvenue] Erreur lors de la vérification :", err);
      await interaction
        .reply({ content: "Une erreur est survenue, réessaie ou contacte le staff.", ephemeral: true })
        .catch(() => {});
    }
  });

  client.login(discordToken);
}

module.exports = { startWelcomeBot };
