"use strict";

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");
const { ensureEntrepriseRole } = require("./entreprise-role");

const VERIFY_BUTTON_ID = "welcome_verify";
const PROFILE_MENU_ID = "welcome_profile";
const PROFILE_DEV = "dev";
const PROFILE_NODEV = "nodev";
const PROFILE_ENTREPRISE = "entreprise";
const PROFILES = [PROFILE_DEV, PROFILE_NODEV, PROFILE_ENTREPRISE];
const ROLE_NAMES = { [PROFILE_DEV]: "Dev (non vérifié)", [PROFILE_NODEV]: "Non-dev" };
const NOTIF_MENU_ID = "welcome_notifs";
// Rôles de notification : un rôle différent par type de ping (créés à la demande, mentionnables).
const NOTIFS = {
  annonces: { name: "🔔 Annonces", label: "Annonces", emoji: "📢", description: "Nouveautés et infos importantes du serveur", color: 0x5865f2, env: "WELCOME_ROLE_ANNOUNCE_ID" },
  giveaways: { name: "🎁 Giveaways", label: "Giveaways", emoji: "🎁", description: "Concours et cadeaux", color: 0xeb459e, env: "WELCOME_ROLE_GIVEAWAY_ID" },
  bugs: { name: "🐛 Bugs", label: "Bugs", emoji: "🐛", description: "Bugs connus, correctifs et maintenance", color: 0xed4245, env: "WELCOME_ROLE_BUGS_ID" },
};
const RULES_TITLE = "📜 Règlement du serveur";
const BRAND_COLOR = 0x5865f2;
const ANNOUNCED_FILE = "welcome-announced.json";
const STATE_FILE = "welcome-state.json";
const ANNOUNCE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Rattaché au Client de moderation-bot.js, comme tous les autres modules : pas
// de token ni de connexion à part, c'est index.js qui appelle login().
function startWelcomeBot(modBot) {
  if (!modBot?.client) {
    console.log("[bienvenue] Client de modération absent — bienvenue non démarrée.");
    return;
  }
  const { client } = modBot;

  let welcomeChannelId, verifiedRoleId, arrivalChannelId;
  try {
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
  const welcomeState = loadJSON(STATE_FILE, { rulesMessageId: null, profileRoles: {}, notifRoles: {} });
  if (!welcomeState.profileRoles) welcomeState.profileRoles = {};
  if (!welcomeState.notifRoles) welcomeState.notifRoles = {};
  function persistWelcomeState() {
    saveJSON(STATE_FILE, welcomeState);
  }

  // Choix faits dans les menus mais pas encore validés : les menus ne donnent AUCUN rôle,
  // ils mémorisent juste le choix. Tout est appliqué au clic sur « J'accepte les règles ».
  // userId -> { profile?: "dev"|"nodev", notifs?: string[] }  (en mémoire : perdu au redémarrage, sans gravité)
  const pendingChoices = new Map();
  function getPending(userId) {
    let p = pendingChoices.get(userId);
    if (!p) {
      p = {};
      pendingChoices.set(userId, p);
    }
    return p;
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
            "Une IA surveille les messages du serveur en continu. 1ʳᵉ et 2ᵉ infractions = avertissement " +
            "en message privé, 3ᵉ = bannissement automatique.",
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
            "Avant d'accepter, choisis ton profil dans le menu ci-dessous : **développeur**, **non-développeur** ou **entreprise**. " +
            "Les devs sont ensuite guidés vers un ticket automatisé pour obtenir le rôle **Dev** vérifié, " +
            "puis choisissent leurs langages de programmation. Les entreprises accèdent aux salons dev, " +
            "au salon de recherche d'emploi et aux vocaux pro.",
        },
        {
          name: "🔔 Notifications (facultatif)",
          value:
            "Choisis dans le second menu ce que tu veux recevoir : **Annonces**, **Giveaways** et/ou **Bugs**. " +
            "Chaque type a son propre rôle : tu ne seras ping que pour ce qui t'intéresse.",
        },
        {
          name: "✅ Validation",
          value:
            "Les menus **n'attribuent rien** par eux-mêmes : ils enregistrent seulement ton choix. " +
            "Tes rôles (Membre, profil, notifications) te sont donnés **uniquement quand tu cliques sur « J'accepte les règles »**.",
        },
        {
          name: "⚠️ Avertissement — décharge de responsabilité",
          value:
            "En acceptant, tu reconnais que le serveur et son staff **déclinent toute responsabilité** pour :\n" +
            "• tout problème avec les autres membres : **token grab**, vol de compte, arnaque, phishing, malware, fichiers ou liens piégés, harcèlement, etc. ;\n" +
            "• toute **fuite ou perte de données**, quelle qu'en soit l'origine ;\n" +
            "• tout dommage résultant de l'utilisation d'un code, d'un fichier ou d'un lien partagé par un membre.\n\n" +
            "🔒 **N'envoie jamais d'informations personnelles** (adresse, téléphone, identité, mots de passe, tokens, codes de vérification, données bancaires…), ni en public ni en message privé. " +
            "Tu es seul responsable de ce que tu partages et de ce que tu exécutes. Si tu n'es pas d'accord, n'accepte pas et quitte le serveur.",
        }
      )
      .setFooter({ text: `${guild.name} · Règlement officiel`, iconURL })
      .setTimestamp();

    if (iconURL) embed.setThumbnail(iconURL);

    const menuRow = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(PROFILE_MENU_ID)
        .setPlaceholder("🧑‍💻 Ton profil : dev, non-dev ou entreprise (à choisir avant d'accepter)")
        .addOptions(
          { label: "Je suis développeur", value: PROFILE_DEV, emoji: "🧑‍💻", description: "Tu pourras demander le rôle Dev vérifié" },
          { label: "Je ne suis pas développeur", value: PROFILE_NODEV, emoji: "🙂", description: "Accès au serveur sans le rôle Dev" },
          { label: "Je représente une entreprise", value: PROFILE_ENTREPRISE, emoji: "🏢", description: "Accès aux salons dev, emploi et vocaux pro" }
        )
    );
    const notifRow = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(NOTIF_MENU_ID)
        .setPlaceholder("🔔 Notifications : annonces, giveaways, bugs (facultatif)")
        .setMinValues(0)
        .setMaxValues(Object.keys(NOTIFS).length)
        .addOptions(
          Object.entries(NOTIFS).map(([key, n]) => ({ label: n.label, value: key, emoji: n.emoji, description: n.description }))
        )
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(VERIFY_BUTTON_ID)
        .setLabel("J'accepte les règles")
        .setEmoji("✅")
        .setStyle(ButtonStyle.Success)
    );
    return { embeds: [embed], components: [menuRow, notifRow, row] };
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
    if (kind === PROFILE_ENTREPRISE) {
      const id = await ensureEntrepriseRole(guild);
      if (!id) throw new Error("rôle Entreprise indisponible");
      return guild.roles.cache.get(id) ?? (await guild.roles.fetch(id));
    }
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
  // Rôles de notification : ID depuis l'env, sinon mémorisé, sinon trouvé par nom, sinon créé.
  async function ensureNotifRole(guild, key) {
    const def = NOTIFS[key];
    const known = [process.env[def.env], welcomeState.notifRoles[key]].filter(Boolean).map((id) => guild.roles.cache.get(id)).find(Boolean);
    if (known) return known;
    await guild.roles.fetch().catch(() => {});
    let role = guild.roles.cache.find((r) => !r.managed && r.name.toLowerCase() === def.name.toLowerCase());
    role ??= await guild.roles.create({
      name: def.name,
      colors: { primaryColor: def.color },
      mentionable: true, // nécessaire pour pouvoir ping le rôle
      reason: "Rôle de notification (accueil)",
    });
    welcomeState.notifRoles[key] = role.id;
    persistWelcomeState();
    return role;
  }

  const currentProfile = (member) => {
    for (const kind of PROFILES) {
      const id = kind === PROFILE_ENTREPRISE ? process.env.ENTREPRISE_ROLE_ID : envRoleIds[kind] || welcomeState.profileRoles[kind];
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
      // Menu : profil -> on mémorise seulement le choix, aucun rôle donné, aucun message.
      if (interaction.isStringSelectMenu() && interaction.customId === PROFILE_MENU_ID) {
        getPending(interaction.user.id).profile = PROFILES.includes(interaction.values[0]) ? interaction.values[0] : PROFILE_NODEV;
        await interaction.deferUpdate();
        return;
      }

      // Menu notifications : idem, on mémorise la sélection (liste vide = aucune notification).
      if (interaction.isStringSelectMenu() && interaction.customId === NOTIF_MENU_ID) {
        getPending(interaction.user.id).notifs = interaction.values.filter((v) => NOTIFS[v]);
        await interaction.deferUpdate();
        return;
      }

      if (!interaction.isButton() || interaction.customId !== VERIFY_BUTTON_ID) return;

      // Clic sur « J'accepte les règles » : c'est ici, et seulement ici, que les rôles sont donnés.
      await interaction.deferReply({ ephemeral: true });
      const member = await interaction.guild.members.fetch(interaction.user.id);
      const pending = pendingChoices.get(interaction.user.id) ?? {};
      const profile = pending.profile ?? currentProfile(member);
      if (!profile) {
        await interaction.editReply(
          "❗ Avant d'accepter, choisis d'abord ton **profil** dans le menu déroulant (dev, non-dev ou entreprise), puis reclique sur **J'accepte les règles**."
        );
        return;
      }

      // 1) Rôle Membre
      const alreadyMember = member.roles.cache.has(verifiedRoleId);
      if (!alreadyMember) await member.roles.add(verifiedRoleId, "Règles acceptées");

      // 2) Rôle de profil (un seul des trois à la fois)
      const profileRole = await ensureProfileRole(interaction.guild, profile);
      if (!member.roles.cache.has(profileRole.id)) await member.roles.add(profileRole, "Questionnaire d'arrivée");
      for (const other of PROFILES.filter((k) => k !== profile)) {
        const otherRole = await ensureProfileRole(interaction.guild, other);
        if (member.roles.cache.has(otherRole.id)) await member.roles.remove(otherRole, "Questionnaire d'arrivée");
      }

      // 3) Notifications : appliquées seulement si le menu a été touché (sinon on ne change rien)
      let notifLine = "";
      if (pending.notifs) {
        const picked = new Set(pending.notifs);
        const active = [];
        for (const key of Object.keys(NOTIFS)) {
          const role = await ensureNotifRole(interaction.guild, key);
          const has = member.roles.cache.has(role.id);
          if (picked.has(key) && !has) await member.roles.add(role, "Notifications choisies");
          else if (!picked.has(key) && has) await member.roles.remove(role, "Notifications retirées");
          if (picked.has(key)) active.push(`<@&${role.id}>`);
        }
        notifLine = active.length ? `🔔 Notifications activées : ${active.join(" ")}\n` : "🔕 Aucune notification activée.\n";
      }
      pendingChoices.delete(interaction.user.id);

      const ticket = mention(process.env.TICKET_DEV_ROLE_GIVER, "le salon du ticket Dev");
      const disclaimer =
        "\n\n⚠️ **Rappel :** nous déclinons toute responsabilité en cas de problème avec d'autres membres " +
        "(token grab, arnaque, phishing, malware…) ou de fuite de données. " +
        "**N'envoie jamais d'informations personnelles.**";
      const head =
        (alreadyMember ? "✅ Choix mis à jour.\n" : "✅ Règles acceptées, bienvenue ! 🎉\n") +
        `🧩 Rôle membre : <@&${verifiedRoleId}>\n` +
        `👤 Profil : <@&${profileRole.id}>\n` +
        notifLine;

      if (profile === PROFILE_DEV) {
        const langs = mention(process.env.CHOIX_LANGUE_STAFF, "le salon des langages");
        await interaction.editReply(
          head +
            "\n**Pour obtenir le rôle Dev vérifié :**\n" +
            `1️⃣ Va dans ${ticket} et clique sur le bouton : un **ticket automatisé** s'ouvre (code dans ta bio GitHub, puis une IA note tes repos, sans le staff).\n` +
            `2️⃣ Choisis tes **langages de programmation** dans ${langs}.` +
            disclaimer
        );
      } else if (profile === PROFILE_ENTREPRISE) {
        await interaction.editReply(
          head +
            "\n🏢 Tu as accès aux **salons dev**, au salon **recherche d'emploi** (pour publier tes offres) " +
            "et au hub **vocal pro** réservé aux Dev vérifiés et aux entreprises." +
            disclaimer
        );
      } else {
        await interaction.editReply(head + `\nSi tu codes un jour, tu pourras demander le rôle Dev depuis ${ticket}.` + disclaimer);
      }
    } catch (err) {
      console.error("[bienvenue] Erreur lors de la vérification :", err);
      const payload = { content: "Une erreur est survenue, réessaie ou contacte le staff.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
  });
}

module.exports = { startWelcomeBot };
