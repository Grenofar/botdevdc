"use strict";

const {
  PermissionFlagsBits,
  GuildVerificationLevel,
  ApplicationCommandOptionType,
  ChannelType,
  EmbedBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { GeminiClient } = require("./gemini");
const supabaseSync = require("./supabase-sync");

// --- Réglages (ajustables selon la taille/activité réelle du serveur) ---
const RAID_JOIN_THRESHOLD = Number(process.env.ANTIRAID_JOIN_THRESHOLD) || 6;
const RAID_WINDOW_MS = Number(process.env.ANTIRAID_WINDOW_MS) || 10_000;
const JOIN_TRACK_WINDOW_MS = 60_000;
const LOCKDOWN_MS = 10 * 60_000;
const RAID_COOLDOWN_MS = 5 * 60_000;
const TIMEOUT_DURATION_MS = 60 * 60_000;
const KICK_THRESHOLD = 65;
const TIMEOUT_THRESHOLD = 35;
const MAX_AUTO_KICKS = 50;
const STATS_CATEGORY_NAME = "📊 STATISTIQUES";
const STATS_MEMBERS_PREFIX = "👥 Membres";
const STATS_ONLINE_PREFIX = "🟢 En ligne";
// Événementiel (join/leave/présence), pas un sondage périodique : le bot
// est informé en temps réel par le Gateway Discord. Mais Discord limite le
// renommage d'un salon à 2 fois par 10 min — donc dès qu'un changement
// arrive, on renomme immédiatement si le dernier renommage date d'assez
// longtemps, sinon on attend juste ce qu'il faut pour rester sous la
// limite (6 min entre deux renommages par salon = large marge sous 2/10min).
const STATS_MIN_UPDATE_INTERVAL_MS = 6 * 60_000;
// Filet de sécurité en plus de l'événementiel, au cas où un événement de
// présence serait manqué (ça arrive, Discord ne garantit pas une livraison
// à 100% sur presenceUpdate pour les gros serveurs) — recale l'affichage
// périodiquement même sans événement déclencheur.
const STATS_SAFETY_RESYNC_MS = 30 * 60_000;

const VERIFICATION_LABELS = {
  [GuildVerificationLevel.None]: "Aucune",
  [GuildVerificationLevel.Low]: "Faible",
  [GuildVerificationLevel.Medium]: "Moyenne",
  [GuildVerificationLevel.High]: "Élevée",
  [GuildVerificationLevel.VeryHigh]: "Téléphone vérifié",
};

function computeRiskScore(joinInfo, otherUsernames) {
  let score = 0;
  const accountAgeMs = Date.now() - joinInfo.createdTimestamp;

  if (accountAgeMs < 60 * 60_000) score += 45;
  else if (accountAgeMs < 24 * 60 * 60_000) score += 30;
  else if (accountAgeMs < 7 * 24 * 60 * 60_000) score += 15;

  if (!joinInfo.hasAvatar) score += 20;

  const base = joinInfo.username.toLowerCase().replace(/[0-9]/g, "");
  const patternMatches = otherUsernames.filter((u) => {
    const otherBase = u.toLowerCase().replace(/[0-9]/g, "");
    return otherBase.length >= 4 && base.length >= 4 && base.slice(0, 4) === otherBase.slice(0, 4);
  });
  if (patternMatches.length >= 2) score += 20;

  return score;
}

// Deux salons vocaux "affichage" (jamais rejoignables) dans une catégorie
// dédiée, renommés périodiquement pour montrer le nombre de membres et de
// connectés — pattern classique, aucune permission/intent en plus de ce que
// ce bot a déjà (Administrator).
async function ensureStatsChannels(guild, categoryId) {
  let category = categoryId
    ? (guild.channels.cache.get(categoryId) ?? (await guild.channels.fetch(categoryId).catch(() => null)))
    : guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === STATS_CATEGORY_NAME);

  if (!category && !categoryId) {
    category = await guild.channels
      .create({ name: STATS_CATEGORY_NAME, type: ChannelType.GuildCategory })
      .catch((err) => {
        console.error("[antiraid] Échec création catégorie stats :", err);
        return null;
      });
  }
  if (!category) {
    if (categoryId) console.error(`[antiraid] Catégorie ANTIRAID_STATS_CATEGORY_ID (${categoryId}) introuvable.`);
    return null;
  }

  const denyConnect = [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }];

  let membersChannel = guild.channels.cache.find(
    (c) => c.parentId === category.id && c.name.startsWith(STATS_MEMBERS_PREFIX)
  );
  if (!membersChannel) {
    membersChannel = await guild.channels
      .create({
        name: `${STATS_MEMBERS_PREFIX} : ...`,
        type: ChannelType.GuildVoice,
        parent: category.id,
        permissionOverwrites: denyConnect,
      })
      .catch((err) => {
        console.error("[antiraid] Échec création salon stats membres :", err);
        return null;
      });
  }

  let onlineChannel = guild.channels.cache.find(
    (c) => c.parentId === category.id && c.name.startsWith(STATS_ONLINE_PREFIX)
  );
  if (!onlineChannel) {
    onlineChannel = await guild.channels
      .create({
        name: `${STATS_ONLINE_PREFIX} : ...`,
        type: ChannelType.GuildVoice,
        parent: category.id,
        permissionOverwrites: denyConnect,
      })
      .catch((err) => {
        console.error("[antiraid] Échec création salon stats en ligne :", err);
        return null;
      });
  }

  if (!membersChannel || !onlineChannel) return null;
  return { membersChannel, onlineChannel };
}

async function refreshStatsChannels(guild, channels) {
  // Le compteur approximatif de l'API (with_counts) inclut les bots et ne
  // peut pas être filtré côté serveur — il faut la vraie liste des membres
  // + leur présence pour exclure les comptes bot des deux compteurs.
  const members = await guild.members.fetch({ withPresences: true }).catch((err) => {
    console.error("[antiraid] Échec récupération des membres (stats) :", err);
    return null;
  });
  if (!members) return;

  const humans = members.filter((m) => !m.user.bot);
  const memberCount = humans.size;
  const onlineCount = humans.filter((m) => m.presence && m.presence.status !== "offline").size;

  await channels.membersChannel.setName(`${STATS_MEMBERS_PREFIX} : ${memberCount}`).catch((err) => {
    console.error("[antiraid] Échec renommage salon membres :", err);
  });
  await channels.onlineChannel.setName(`${STATS_ONLINE_PREFIX} : ${onlineCount}`).catch((err) => {
    console.error("[antiraid] Échec renommage salon en ligne :", err);
  });

  // Même calcul, réutilisé pour le compteur live affiché sur le site (voir
  // supabase-sync.js::upsertServerStats) — pas de second fetch withPresences.
  supabaseSync.upsertServerStats(memberCount, onlineCount).catch(() => {});
}

// Partage le Client de modération (voir startModerationBot()) au lieu
// d'ouvrir sa propre connexion sous un second token — modBot.client a déjà
// les intents privilégiés GuildMembers/GuildPresences nécessaires ici.
function startAntiRaidBot(modBot) {
  if (!modBot?.client) {
    console.log("[antiraid] Bot de modération indisponible — bot anti-raid désactivé (même compte Discord, pas de token séparé).");
    return;
  }

  let alertChannelId, staffRoleId, geminiApiKey;
  try {
    alertChannelId = requireEnv("ANTIRAID_ALERT_CHANNEL_ID");
    staffRoleId = requireEnv("ANTIRAID_STAFF_ROLE_ID");
    geminiApiKey = requireEnv("GEMINI_API_KEY");
  } catch (err) {
    console.error(`[antiraid] ${err.message} — bot anti-raid désactivé.`);
    return;
  }
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const gemini = new GeminiClient(geminiApiKey, geminiModel);

  // Optionnel — catégorie existante où poser les 2 salons stats, au lieu
  // d'en créer une nouvelle nommée "📊 STATISTIQUES".
  const statsCategoryId = process.env.ANTIRAID_STATS_CATEGORY_ID || null;

  // Liste blanche des bots du projet — vide par défaut : tant qu'elle n'est
  // pas remplie, la protection anti-bot est inactive (fail open) plutôt que
  // de risquer de bannir un des 5 bots légitimes au moindre redémarrage sur
  // un serveur pas encore configuré.
  const allowedBotIds = new Set(
    (process.env.ANTIRAID_ALLOWED_BOT_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  );

  /** @type {{id: string, username: string, createdTimestamp: number, hasAvatar: boolean, joinedAt: number}[]} */
  const recentJoins = [];

  const raidState = {
    active: false,
    previousVerificationLevel: null,
    kickedCount: 0,
    cooldownTimer: null,
  };

  const statsSyncState = {
    channels: null,
    lastUpdate: 0,
    timer: null,
  };

  const client = modBot.client;

  async function resolveChannel(guild, channelId) {
    const cached = guild.channels.cache.get(channelId);
    if (cached) return cached;
    return guild.channels.fetch(channelId).catch((err) => {
      console.error(`[antiraid] Salon (${channelId}) inaccessible : ${err.message}`);
      return null;
    });
  }

  // Événementiel : appelé dès qu'un join/leave/changement de présence
  // arrive. Renomme tout de suite si le dernier renommage date d'assez
  // longtemps, sinon programme le prochain renommage pile à la fin du
  // cooldown (jamais plus tard que nécessaire) au lieu d'attendre le
  // prochain tick d'un sondage fixe. Pas besoin de retenir les appels reçus
  // pendant qu'un renommage est déjà programmé : refreshStatsChannels()
  // relit toujours l'état Discord en direct au moment où elle s'exécute
  // (jamais une donnée figée au moment de l'appel), donc ce renommage déjà
  // en attente reflétera automatiquement tout changement survenu entre
  // temps — programmer un second renommage en plus serait redondant.
  function scheduleStatsSync(guild) {
    if (!statsSyncState.channels || statsSyncState.timer) return;

    const elapsed = Date.now() - statsSyncState.lastUpdate;
    const delay = Math.max(0, STATS_MIN_UPDATE_INTERVAL_MS - elapsed);

    statsSyncState.timer = setTimeout(async () => {
      statsSyncState.timer = null;
      statsSyncState.lastUpdate = Date.now();
      await refreshStatsChannels(guild, statsSyncState.channels);
    }, delay);
  }

  async function deactivateRaidMode(guild, reason) {
    raidState.active = false;
    const restoreLevel = raidState.previousVerificationLevel ?? guild.verificationLevel;
    raidState.previousVerificationLevel = null;

    await guild.setVerificationLevel(restoreLevel, reason).catch((err) => {
      console.error("[antiraid] Échec restauration du niveau de vérification :", err);
    });
    await guild.setIncidentActions({ invitesDisabledUntil: null, dmsDisabledUntil: null }).catch((err) => {
      console.error("[antiraid] Échec restauration invitations/MP :", err);
    });

    console.log(`[antiraid] Mode raid désactivé (${reason}).`);
  }

  function scheduleRaidCooldown(guild) {
    clearTimeout(raidState.cooldownTimer);
    raidState.cooldownTimer = setTimeout(() => {
      deactivateRaidMode(guild, "fin du raid (aucune arrivée suspecte récente)");
    }, RAID_COOLDOWN_MS);
  }

  function buildAlertEmbed(description, color) {
    return new EmbedBuilder().setColor(color).setTitle("🚨 Anti-raid").setDescription(description);
  }

  async function activateRaidMode(guild, windowJoins) {
    raidState.active = true;
    raidState.previousVerificationLevel = guild.verificationLevel;
    raidState.kickedCount = 0;

    await guild
      .setVerificationLevel(GuildVerificationLevel.VeryHigh, "Raid détecté (automatique)")
      .catch((err) => console.error("[antiraid] Échec setVerificationLevel :", err));

    const lockUntil = new Date(Date.now() + LOCKDOWN_MS);
    await guild
      .setIncidentActions({ invitesDisabledUntil: lockUntil, dmsDisabledUntil: lockUntil })
      .catch((err) => console.error("[antiraid] Échec setIncidentActions :", err));

    const usernames = windowJoins.map((j) => j.username);
    const description =
      `**${windowJoins.length} arrivées en moins de ${RAID_WINDOW_MS / 1000}s.**\n\n` +
      "Actions immédiates :\n" +
      `• Niveau de vérification → **${VERIFICATION_LABELS[GuildVerificationLevel.VeryHigh]}** ` +
      `(était : ${VERIFICATION_LABELS[raidState.previousVerificationLevel] ?? "?"})\n` +
      `• Invitations et messages privés coupés ${LOCKDOWN_MS / 60_000} min\n` +
      "• Chaque nouvel arrivant est noté et sanctionné automatiquement selon son score de risque\n\n" +
      `Comptes de la vague : ${usernames.map((u) => `\`${u}\``).join(", ")}`;

    const alertChannel = await resolveChannel(guild, alertChannelId);
    const sentAlert = await alertChannel
      ?.send({ content: `<@&${staffRoleId}>`, allowedMentions: { roles: [staffRoleId] }, embeds: [buildAlertEmbed(description, 0xed4245)] })
      .catch((err) => {
        console.error("[antiraid] Échec envoi de l'alerte :", err);
        return null;
      });

    gemini
      .analyzeJoinBurst(usernames)
      .then(async (analysis) => {
        await sentAlert?.reply(`🧠 Analyse IA : ${analysis}`).catch(() => {});
      })
      .catch((err) => console.error("[antiraid] Erreur analyse IA :", err));
  }

  async function handleSuspiciousJoin(member, joinInfo, guild) {
    const others = recentJoins.filter((j) => j.id !== joinInfo.id).map((j) => j.username);
    const score = computeRiskScore(joinInfo, others);

    if (score >= KICK_THRESHOLD) {
      if (raidState.kickedCount >= MAX_AUTO_KICKS) {
        console.warn("[antiraid] Limite d'auto-kick atteinte — passe en revue manuelle requise.");
        return;
      }
      await member.kick(`Anti-raid automatique (score ${score})`).catch((err) => {
        console.error("[antiraid] Échec kick :", err);
      });
      raidState.kickedCount++;
    } else if (score >= TIMEOUT_THRESHOLD) {
      await member.timeout(TIMEOUT_DURATION_MS, `Anti-raid automatique (score ${score})`).catch((err) => {
        console.error("[antiraid] Échec timeout :", err);
      });
    }
  }

  async function registerCommand(definition) {
    // Commande de guilde (serveur) plutôt que globale : apparaît
    // instantanément au lieu de mettre jusqu'à 1h à se propager.
    const target = client.guilds.cache.first()?.commands ?? client.application.commands;
    await target.create(definition).catch((err) => {
      console.error(`[antiraid] Échec enregistrement de la commande "${definition.name}" :`, err);
    });
  }

  client.once("clientReady", async () => {
    console.log(`[antiraid] Connecté en tant que ${client.user.tag}`);
    // Chaque commande s'enregistre indépendamment : un échec sur l'une
    // n'empêche plus les suivantes de s'enregistrer.
    await registerCommand({
      name: "raid-status",
      description: "Affiche l'état actuel du système anti-raid",
    });
    await registerCommand({
      name: "lockdown",
      description: "Verrouille manuellement le serveur (invitations + MP coupés, vérification maximale)",
      options: [
        {
          name: "minutes",
          description: "Durée en minutes (défaut 10)",
          type: ApplicationCommandOptionType.Integer,
          required: false,
        },
      ],
    });
    await registerCommand({
      name: "unlock",
      description: "Lève le verrouillage anti-raid en cours (manuel ou automatique)",
    });
    await registerCommand({
      name: "signaler-vocal",
      description: "Signale un problème dans le salon vocal où tu es actuellement connecté",
      options: [
        {
          name: "raison",
          description: "Décris rapidement ce qui se passe (optionnel)",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
      ],
    });

    const guild = client.guilds.cache.first();
    if (guild) {
      const statsChannels = await ensureStatsChannels(guild, statsCategoryId);
      if (statsChannels) {
        statsSyncState.channels = statsChannels;
        statsSyncState.lastUpdate = Date.now();
        await refreshStatsChannels(guild, statsChannels);
        // Filet de sécurité : recale l'affichage même si un événement de
        // présence a été manqué entre-temps (pas garanti à 100% par Discord
        // sur les gros serveurs).
        setInterval(() => scheduleStatsSync(guild), STATS_SAFETY_RESYNC_MS);
      }
    }
  });

  client.on("guildMemberAdd", async (member) => {
    if (member.user.bot) {
      // Les bots ne comptent jamais comme arrivée suspecte pour la
      // détection de raid (un burst de bots qu'on ajoute soi-même ne doit
      // pas déclencher un lockdown).
      if (allowedBotIds.size > 0 && !allowedBotIds.has(member.id)) {
        await member
          .ban({ reason: "Bot non autorisé (absent de ANTIRAID_ALLOWED_BOT_IDS)" })
          .catch((err) => console.error("[antiraid] Échec ban bot non autorisé :", err));
        const alertChannel = await resolveChannel(member.guild, alertChannelId);
        await alertChannel
          ?.send(`🤖 Bot non autorisé banni instantanément : **${member.user.tag}** (\`${member.id}\`).`)
          .catch(() => {});
      }
      return;
    }

    scheduleStatsSync(member.guild);

    const now = Date.now();
    const joinInfo = {
      id: member.id,
      username: member.user.username,
      createdTimestamp: member.user.createdTimestamp,
      hasAvatar: Boolean(member.user.avatar),
      joinedAt: now,
    };

    recentJoins.push(joinInfo);
    while (recentJoins.length && now - recentJoins[0].joinedAt > JOIN_TRACK_WINDOW_MS) {
      recentJoins.shift();
    }

    const windowJoins = recentJoins.filter((j) => now - j.joinedAt <= RAID_WINDOW_MS);

    if (!raidState.active && windowJoins.length >= RAID_JOIN_THRESHOLD) {
      await activateRaidMode(member.guild, windowJoins);
    }

    if (raidState.active) {
      await handleSuspiciousJoin(member, joinInfo, member.guild);
      scheduleRaidCooldown(member.guild);
    }
  });

  client.on("guildMemberRemove", (member) => {
    if (member.user.bot) return; // bots exclus des deux compteurs
    scheduleStatsSync(member.guild);
  });

  client.on("presenceUpdate", (oldPresence, newPresence) => {
    if (newPresence?.member?.user?.bot) return; // bots exclus des deux compteurs
    const status = newPresence?.status;
    const previousStatus = oldPresence?.status;
    // Ne redéclenche pas pour un simple changement d'activité/statut Rich
    // Presence (jeu en cours, etc.) — seul un vrai passage en ligne/hors
    // ligne (donc idle/dnd/online <-> offline) doit compter, sinon on
    // gaspille des renommages pour rien.
    const wasOnline = previousStatus && previousStatus !== "offline";
    const isOnline = status && status !== "offline";
    if (wasOnline === isOnline) return;
    if (newPresence?.guild) scheduleStatsSync(newPresence.guild);
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (!["raid-status", "lockdown", "unlock", "signaler-vocal"].includes(interaction.commandName)) return;

    try {
      // Ouvert à tout le monde, contrairement aux 3 commandes ci-dessous
      // (réservées à Gérer le serveur) — n'importe quel membre doit
      // pouvoir signaler un problème au staff.
      if (interaction.commandName === "signaler-vocal") {
        const voiceChannel = interaction.member?.voice?.channel;
        if (!voiceChannel) {
          await interaction.reply({
            content: "Tu dois être connecté à un salon vocal pour le signaler.",
            ephemeral: true,
          });
          return;
        }

        const reason = interaction.options.getString("raison");
        const alertChannel = await resolveChannel(interaction.guild, alertChannelId);
        const presentMembers = [...voiceChannel.members.values()].map((m) => m.user.tag ?? m.user.username);

        const embed = new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle("🚨 Signalement vocal")
          .setDescription(
            `${interaction.user} signale ${voiceChannel} (**${voiceChannel.name}**).\n` +
              (reason ? `Motif : ${reason}` : "Aucun motif précisé.")
          )
          .addFields({ name: "Présents dans le salon", value: presentMembers.join(", ") || "personne" })
          .setTimestamp();

        await alertChannel
          ?.send({ content: `<@&${staffRoleId}>`, allowedMentions: { roles: [staffRoleId] }, embeds: [embed] })
          .catch((err) => console.error("[antiraid] Échec envoi du signalement vocal :", err));

        await interaction.reply({ content: "Signalement envoyé au staff, merci.", ephemeral: true });
        return;
      }

      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({
          content: "Il te faut la permission Gérer le serveur pour faire ça.",
          ephemeral: true,
        });
        return;
      }

      if (interaction.commandName === "raid-status") {
        const level = VERIFICATION_LABELS[interaction.guild.verificationLevel] ?? "?";
        await interaction.reply({
          content:
            `Statut : ${raidState.active ? "🔴 mode raid actif" : "🟢 normal"}\n` +
            `Arrivées suivies (${JOIN_TRACK_WINDOW_MS / 1000}s) : ${recentJoins.length}\n` +
            `Niveau de vérification actuel : ${level}\n` +
            `Comptes auto-kickés durant l'épisode en cours : ${raidState.kickedCount}`,
          ephemeral: true,
        });
        return;
      }

      if (interaction.commandName === "lockdown") {
        const minutes = interaction.options.getInteger("minutes") ?? 10;
        if (!raidState.active) {
          raidState.active = true;
          raidState.previousVerificationLevel = interaction.guild.verificationLevel;
          raidState.kickedCount = 0;
        }
        await interaction.guild.setVerificationLevel(
          GuildVerificationLevel.VeryHigh,
          `Verrouillage manuel par ${interaction.user.tag}`
        );
        const until = new Date(Date.now() + minutes * 60_000);
        await interaction.guild.setIncidentActions({
          invitesDisabledUntil: until,
          dmsDisabledUntil: until,
        });
        scheduleRaidCooldown(interaction.guild);
        await interaction.reply(`🔒 Serveur verrouillé pour ${minutes} minute(s).`);
        return;
      }

      if (interaction.commandName === "unlock") {
        clearTimeout(raidState.cooldownTimer);
        await deactivateRaidMode(interaction.guild, `déverrouillage manuel par ${interaction.user.tag}`);
        await interaction.reply("🔓 Verrouillage levé.");
        return;
      }
    } catch (err) {
      console.error("[antiraid] Erreur commande :", err);
      await interaction
        .reply({ content: "Une erreur est survenue.", ephemeral: true })
        .catch(() => {});
    }
  });

  // Pas de client.login() ici : moderation-bot.js s'en charge, une fois
  // que tous les modules partageant ce client ont fini de s'y attacher.
}

module.exports = { startAntiRaidBot };
