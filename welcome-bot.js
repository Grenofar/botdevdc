"use strict";

const {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");

const VERIFY_BUTTON_ID = "welcome_verify";
const PROFILE_MENU_ID = "welcome_profile";
const PROFILE_DEV = "dev";
const PROFILE_NODEV = "nodev";
const ROLE_NAMES = { [PROFILE_DEV]: "Dev (non vérifié)", [PROFILE_NODEV]: "Non-dev" };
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
  const welcomeState = loadJSON(STATE_FILE, { rulesMessageId: null, profileRoles: {} });
  if (!welcomeState.profileRoles) welcomeState.profileRoles = {};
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
        },
        {
          name: "🧑‍💻 Questionnaire d'arrivée",
          value:
            "Avant d'accepter, choisis dans le menu ci-dessous si tu es **développeur ou non** (deux rôles différents). " +
            "Les devs sont ensuite guidés vers un ticket automatisé pour obtenir le rôle **Dev** vérifié, " +
            "puis choisissent leurs langages de programmation.",
        }
      )
      .setFooter({ text: `${guild.name} · Règlement officiel`, iconURL })
      .setTimestamp();

    if (iconURL) embed.setThumbnail(iconURL);

    const menuRow = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(PROFILE_MENU_ID)
        .setPlaceholder("🧑‍💻 Es-tu développeur ? (à choisir avant d'accepter)")
        .addOptions(
          { label: "Je suis développeur", value: PROFILE_DEV, emoji: "🧑‍💻", description: "Tu pourras demander le rôle Dev vérifié" },
          { label: "Je ne suis pas développeur", value: PROFILE_NODEV, emoji: "🙂", description: "Accès au serveur sans le rôle Dev" }
        )
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(VERIFY_BUTTON_ID)
        .setLabel("J'accepte les règles")
        .setEmoji("✅")
        .setStyle(ButtonStyle.Success)
    );
    return { embeds: [embed], components: [menuRow, row] };
  }

  async function ensureRulesPosted(channel) {
    if (welcomeState.rulesMessageId) {
      const existing = await channel.messages.fetch(welcomeState.rulesMessageId).catch(() => null);
      if (existing) {
        // Met à jour le message existant (nouveau texte + bouton) sans en reposter un.
        await existing.edit(buildRulesMessage(channel.guild)).catch((err) => {
          console.error("[bienvenue] Mise à jour des règles impossible :", err);
        });
        return;
      }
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
          "Profite bien ! 🎉"
      )
      .setFooter({ text: member.guild.name, iconURL: guildIconURL })
      .setTimestamp();

    await channel.send({ embeds: [embed] }).catch((err) => {
      console.error("[bienvenue] Échec de l'envoi dans le salon d'arrivée :", err);
    });
  });

  const mention = (id, fallback) => (id ? `<#${id}>` : fallback);

  // Rôles de profil (dev / pas dev) : ID depuis l'env s'il existe, sinon mémorisé, sinon trouvé par nom, sinon créé.
  const envRoleIds = {
    [PROFILE_DEV]: process.env.WELCOME_ROLE_DEV_ID || null,
    [PROFILE_NODEV]: process.env.WELCOME_ROLE_NODEV_ID || null,
  };
  async function ensureProfileRole(guild, kind) {
    const known = [envRoleIds[kind], welcomeState.profileRoles[kind]].filter(Boolean).map((id) => guild.roles.cache.get(id)).find(Boolean);
    if (known) return known;
    await guild.roles.fetch().catch(() => {});
    let role = guild.roles.cache.find((r) => !r.managed && r.name.toLowerCase() === ROLE_NAMES[kind].toLowerCase());
    role ??= await guild.roles.create({
      name: ROLE_NAMES[kind],
      colors: { primaryColor: kind === PROFILE_DEV ? 0x3498db : 0x95a5a6 },
      reason: "Rôle de profil du questionnaire d'arrivée",
    });
    welcomeState.profileRoles[kind] = role.id;
    persistWelcomeState();
    return role;
  }
  const currentProfile = (member) => {
    for (const kind of [PROFILE_DEV, PROFILE_NODEV]) {
      const id = envRoleIds[kind] || welcomeState.profileRoles[kind];
      if (id && member.roles.cache.has(id)) return kind;
    }
    return null;
  };

  // Quand le rôle Dev VÉRIFIÉ est attribué (ticket), on retire « Dev (non vérifié) ».
  client.on("guildMemberUpdate", async (oldMember, newMember) => {
    try {
      const verifiedDev = process.env.DEV_ROLE;
      const pendingId = envRoleIds[PROFILE_DEV] || welcomeState.profileRoles[PROFILE_DEV];
      if (!verifiedDev || !pendingId) return;
      if (newMember.roles.cache.has(verifiedDev) && newMember.roles.cache.has(pendingId)) {
        await newMember.roles.remove(pendingId, "Rôle Dev vérifié obtenu");
      }
    } catch (err) {
      console.error("[bienvenue] Retrait du rôle « Dev (non vérifié) » impossible :", err.message);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      // Menu : dev ou pas -> un seul des deux rôles à la fois
      if (interaction.isStringSelectMenu() && interaction.customId === PROFILE_MENU_ID) {
        const kind = interaction.values[0] === PROFILE_DEV ? PROFILE_DEV : PROFILE_NODEV;
        const other = kind === PROFILE_DEV ? PROFILE_NODEV : PROFILE_DEV;
        await interaction.deferReply({ ephemeral: true });
        const role = await ensureProfileRole(interaction.guild, kind);
        const otherRole = await ensureProfileRole(interaction.guild, other);
        const member = await interaction.guild.members.fetch(interaction.user.id);
        if (!member.roles.cache.has(role.id)) await member.roles.add(role, "Questionnaire d'arrivée");
        if (member.roles.cache.has(otherRole.id)) await member.roles.remove(otherRole, "Questionnaire d'arrivée");
        await interaction.editReply(
          `Profil enregistré : **${role.name}**. ` +
            (member.roles.cache.has(verifiedRoleId) ? "" : "Tu peux maintenant cliquer sur **J'accepte les règles**.")
        );
        return;
      }

      if (!interaction.isButton() || interaction.customId !== VERIFY_BUTTON_ID) return;

      const member = await interaction.guild.members.fetch(interaction.user.id);
      const profile = currentProfile(member);
      if (!profile) {
        await interaction.reply({
          content: "❗ Avant d'accepter, choisis d'abord dans le **menu déroulant** si tu es développeur ou non.",
          ephemeral: true,
        });
        return;
      }
      if (member.roles.cache.has(verifiedRoleId)) {
        await interaction.reply({ content: "Tu as déjà le rôle Membre.", ephemeral: true });
        return;
      }
      await member.roles.add(verifiedRoleId);

      const chatChannel = mention(process.env.CHANNEL_ID, "#salon-avec-bot");
      const ticket = mention(process.env.TICKET_DEV_ROLE_GIVER, "le salon du ticket Dev");
      if (profile === PROFILE_DEV) {
        const langs = mention(process.env.CHOIX_LANGUE_STAFF, "le salon des langages");
        await interaction.reply({
          content:
            "✅ Rôle Membre attribué, bienvenue ! 🧑‍💻\n\n" +
            "**Pour obtenir le rôle Dev vérifié :**\n" +
            `1️⃣ Va dans ${ticket} et clique sur le bouton : un **ticket automatisé** s'ouvre (preuve GitHub ou capture d'écran, vérifiée par une IA, sans le staff).\n` +
            `2️⃣ Choisis tes **langages de programmation** dans ${langs}.\n\n` +
            `Tu peux aussi essayer notre bot IA dans ${chatChannel}.`,
          ephemeral: true,
        });
      } else {
        await interaction.reply({
          content:
            "✅ Rôle Membre attribué, bienvenue sur le serveur !\n" +
            `Tu peux essayer notre bot IA dans ${chatChannel}. Si tu codes un jour, tu pourras demander le rôle Dev depuis ${ticket}.`,
          ephemeral: true,
        });
      }
    } catch (err) {
      console.error("[bienvenue] Erreur lors de la vérification :", err);
      const payload = { content: "Une erreur est survenue, réessaie ou contacte le staff.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
  });

  client.login(discordToken);
}

module.exports = { startWelcomeBot };
