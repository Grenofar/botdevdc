"use strict";

const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ChannelType,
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
const DEV_CATEGORY_NAME = "💻 ESPACE DEV";
const DEV_TEXT_CHANNEL_NAME = "💻・dev-general";
const DEV_VOICE_CHANNEL_NAME = "🔊 Vocal Dev";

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

  // Qui a déjà eu droit à l'annonce d'arrivée — évite de re-poster à chaque
  // fois si quelqu'un rejoint/quitte/rejoint le serveur en boucle.
  const announcedUserIds = new Set(loadJSON(ANNOUNCED_FILE, []));
  function persistAnnounced() {
    saveJSON(ANNOUNCED_FILE, [...announcedUserIds]);
  }

  // Retient l'ID du message de règles plutôt que de le rechercher parmi
  // les derniers messages à chaque redémarrage.
  const welcomeState = loadJSON(STATE_FILE, {
    rulesMessageId: null,
    devCategoryId: null,
    devTextChannelId: null,
    devVoiceChannelId: null,
  });
  function persistWelcomeState() {
    saveJSON(STATE_FILE, welcomeState);
  }

  // Base du serveur demandée : avant de valider les règles, un nouveau
  // membre ne doit rien voir — ça reste une question de permissions de
  // salon (@everyone sans accès par défaut, débloqué pour le rôle Membre),
  // pas quelque chose que ce bot peut imposer à ta place. Ce qu'il peut
  // faire : créer lui-même le premier espace réservé aux membres vérifiés,
  // un salon texte + un salon vocal "dev", avec les permissions déjà
  // posées correctement (@everyone refusé, rôle Membre autorisé) — pas
  // besoin de les créer à la main. Idempotent comme les autres bots du
  // projet (salon stats, salon quarantaine...) : relance sans risque de
  // doublon, ne crée que ce qui manque.
  async function ensureDevSpace(guild) {
    let category = welcomeState.devCategoryId
      ? await guild.channels.fetch(welcomeState.devCategoryId).catch(() => null)
      : null;
    if (!category) {
      category =
        guild.channels.cache.find(
          (c) => c.type === ChannelType.GuildCategory && c.name === DEV_CATEGORY_NAME
        ) ?? null;
    }
    if (!category) {
      category = await guild.channels
        .create({ name: DEV_CATEGORY_NAME, type: ChannelType.GuildCategory })
        .catch((err) => {
          console.error("[bienvenue] Échec création catégorie dev :", err);
          return null;
        });
    }
    if (!category) return;
    if (welcomeState.devCategoryId !== category.id) {
      welcomeState.devCategoryId = category.id;
      persistWelcomeState();
    }

    const overwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: verifiedRoleId,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
      },
    ];

    let textChannel = welcomeState.devTextChannelId
      ? await guild.channels.fetch(welcomeState.devTextChannelId).catch(() => null)
      : null;
    if (!textChannel) {
      textChannel = await guild.channels
        .create({
          name: DEV_TEXT_CHANNEL_NAME,
          type: ChannelType.GuildText,
          parent: category.id,
          permissionOverwrites: overwrites,
        })
        .catch((err) => {
          console.error("[bienvenue] Échec création salon texte dev :", err);
          return null;
        });
      if (textChannel) {
        welcomeState.devTextChannelId = textChannel.id;
        persistWelcomeState();
      }
    } else {
      await textChannel.permissionOverwrites.set(overwrites).catch(() => {});
    }

    const voiceOverwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: verifiedRoleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
    ];

    let voiceChannel = welcomeState.devVoiceChannelId
      ? await guild.channels.fetch(welcomeState.devVoiceChannelId).catch(() => null)
      : null;
    if (!voiceChannel) {
      voiceChannel = await guild.channels
        .create({
          name: DEV_VOICE_CHANNEL_NAME,
          type: ChannelType.GuildVoice,
          parent: category.id,
          permissionOverwrites: voiceOverwrites,
        })
        .catch((err) => {
          console.error("[bienvenue] Échec création salon vocal dev :", err);
          return null;
        });
      if (voiceChannel) {
        welcomeState.devVoiceChannelId = voiceChannel.id;
        persistWelcomeState();
      }
    } else {
      await voiceChannel.permissionOverwrites.set(voiceOverwrites).catch(() => {});
    }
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

    const guild = client.guilds.cache.first();
    if (guild) {
      await ensureDevSpace(guild).catch((err) => {
        console.error("[bienvenue] Échec mise en place de l'espace dev :", err);
      });
    }
  });

  client.on("guildMemberAdd", async (member) => {
    const channel = member.guild.channels.cache.get(arrivalChannelId);
    if (!channel) return;
    if (announcedUserIds.has(member.id)) return;
    announcedUserIds.add(member.id);
    persistAnnounced();

    const guildIconURL = member.guild.iconURL({ size: 256 }) ?? undefined;

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setAuthor({ name: member.user.username, iconURL: member.displayAvatarURL({ size: 256 }) })
      .setThumbnail(member.displayAvatarURL({ size: 256 }))
      .setTitle("👋 Nouvelle arrivée sur le serveur")
      .setDescription(
        `Bienvenue ${member} !\n\n` +
          `Direction <#${welcomeChannelId}> pour lire le règlement et débloquer l'accès complet au serveur.`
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
      const devChannelMention = welcomeState.devTextChannelId ? `<#${welcomeState.devTextChannelId}>` : "l'espace dev";
      await interaction.reply({
        content:
          `✅ Rôle Membre attribué, bienvenue sur le serveur !\n` +
          `Tu peux essayer notre bot IA dans ${chatChannelMention}, et retrouver les autres devs dans ${devChannelMention}.`,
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
