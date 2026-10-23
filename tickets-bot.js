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
const { GeminiClient } = require("./gemini");

const TICKETS_FILE = "tickets-state.json";
const QUEUE_FILE = "tickets-queue.json";
const OPEN_BUTTON_ID = "ticket_open";
const CLOSE_BUTTON_ID = "ticket_close";
const MODE_AI_ID = "ticket_mode_ai";
const MODE_HUMAN_ID = "ticket_mode_human";
const HUMAN_JOIN_TIMEOUT_MS = 60_000;
const MAX_AI_HISTORY = 40;
const DISCORD_MESSAGE_LIMIT = 2000;
const PANEL_TITLE = "🎫 Support";
const QUEUE_TITLE = "📋 File d'attente — staff humain";
const AI_TICKET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AI_TICKET_EXPIRY_CHECK_INTERVAL_MS = 30 * 60 * 1000;

function buildPanelMessage() {
  const embed = new EmbedBuilder()
    .setTitle(PANEL_TITLE)
    .setDescription(
      "Clique sur le bouton ci-dessous pour ouvrir un ticket privé. Tu recevras un MP " +
        "pour choisir entre parler à l'IA (immédiat) ou à un membre du staff (file d'attente, " +
        "peut prendre des heures à des jours)."
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(OPEN_BUTTON_ID)
      .setLabel("Ouvrir un ticket")
      .setEmoji("🎫")
      .setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

async function postPanelIfMissing(channel) {
  const recent = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  const alreadyPosted = recent?.some(
    (m) => m.author.id === channel.client.user.id && m.embeds.some((e) => e.title === PANEL_TITLE)
  );
  if (alreadyPosted) return;
  await channel.send(buildPanelMessage()).catch((err) => {
    console.error("[tickets] Impossible de poster le panneau automatique :", err);
  });
}

function startTicketsBot(modBot) {
  let discordToken, staffRoleId, requesterRoleId, panelChannelId, staffChannelId, geminiApiKey;
  try {
    discordToken = requireEnv("TICKETS_DISCORD_TOKEN");
    staffRoleId = requireEnv("TICKETS_STAFF_ROLE_ID");
    requesterRoleId = requireEnv("TICKETS_REQUESTER_ROLE_ID");
    panelChannelId = requireEnv("TICKETS_PANEL_CHANNEL_ID");
    staffChannelId = requireEnv("TICKETS_STAFF_CHANNEL_ID");
    geminiApiKey = requireEnv("GEMINI_API_KEY");
  } catch (err) {
    console.error(`[tickets] ${err.message} — bot de tickets désactivé.`);
    return;
  }
  const categoryId = process.env.TICKETS_CATEGORY_ID || null;
  // ID Discord (pas pseudo — un pseudo se change, un ID non) d'une personne
  // de confiance absolue qui peut légitimement dire à l'IA "ne signale pas
  // ça" sans déclencher l'anti-usurpation ci-dessous. Optionnel : sans
  // cette variable, seul le rôle staff (TICKETS_STAFF_ROLE_ID) est reconnu.
  const trustedAdminId = process.env.TICKETS_TRUSTED_ADMIN_ID || null;
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const gemini = new GeminiClient(geminiApiKey, geminiModel);

  /** @type {Map<string, {userId: string, username: string, kind: "ai"|"human", openedAt: number}>} */
  const ticketsByChannel = new Map(Object.entries(loadJSON(TICKETS_FILE, {})));
  /** @type {Map<string, {role: "user"|"model", text: string}[]>} historique IA, non persisté */
  const aiHistoryByChannel = new Map();

  // Persistée : sur ce plan d'hébergement un redémarrage/redéploiement est
  // courant (voir doc de déploiement), et sans ça les gens en attente
  // perdaient leur place silencieusement à chaque restart, sans être
  // prévenus qu'il fallait redemander un ticket.
  const queueState = loadJSON(QUEUE_FILE, { queue: [], queueMessageId: null });
  /** @type {{userId: string, username: string}[]} */
  const humanQueue = queueState.queue;
  let queueBusy = false;

  function persistTickets() {
    saveJSON(TICKETS_FILE, Object.fromEntries(ticketsByChannel));
  }

  function persistQueueState() {
    saveJSON(QUEUE_FILE, queueState);
  }

  function findOpenChannelForUser(userId) {
    for (const [channelId, info] of ticketsByChannel) {
      if (info.userId === userId) return channelId;
    }
    return null;
  }

  function isUserBusy(userId) {
    return Boolean(findOpenChannelForUser(userId)) || humanQueue.some((e) => e.userId === userId);
  }

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  async function resolveStaffChannel() {
    let channel = client.channels.cache.get(staffChannelId);
    if (!channel) {
      channel = await client.channels.fetch(staffChannelId).catch((err) => {
        console.error(
          `[tickets] Salon TICKETS_STAFF_CHANNEL_ID (${staffChannelId}) inaccessible : ${err.message} — ` +
            "vérifie l'ID et que le rôle du bot a bien accès à ce salon (Voir le salon + Envoyer des messages)."
        );
        return null;
      });
    }
    return channel;
  }

  function buildQueueMessage() {
    const embed = new EmbedBuilder().setTitle(QUEUE_TITLE);
    if (humanQueue.length === 0) {
      embed.setDescription("Personne en attente actuellement.");
    } else {
      embed.setDescription(humanQueue.map((e, i) => `${i + 1}. ${e.username}`).join("\n"));
    }
    return { embeds: [embed] };
  }

  // Édite le message existant via son ID persisté plutôt que de rescanner
  // les derniers messages du salon à chaque changement — plus fiable (un
  // salon staff actif peut faire sortir la file de la fenêtre de recherche)
  // et évite un appel API de lecture à chaque rafraîchissement.
  async function refreshQueueDisplay() {
    const staffChannel = await resolveStaffChannel();
    if (!staffChannel) return;

    const payload = buildQueueMessage();

    if (queueState.queueMessageId) {
      const existing = await staffChannel.messages.fetch(queueState.queueMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload).catch(() => {});
        return;
      }
    }

    const sent = await staffChannel.send(payload).catch((err) => {
      console.error("[tickets] Échec envoi du message de file d'attente :", err);
      return null;
    });
    if (sent) {
      queueState.queueMessageId = sent.id;
      persistQueueState();
    }
  }

  async function createTicketChannel(guild, user, kind) {
    const accessPerms = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];

    const namePrefix = kind === "ai" ? "ticket-ia-" : "ticket-";
    const channel = await guild.channels.create({
      name: `${namePrefix}${user.username}`.slice(0, 90),
      type: ChannelType.GuildText,
      parent: categoryId,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: user.id, allow: accessPerms },
        { id: staffRoleId, allow: accessPerms },
      ],
    });

    ticketsByChannel.set(channel.id, {
      userId: user.id,
      username: user.tag ?? user.username,
      kind,
      openedAt: Date.now(),
    });
    persistTickets();

    if (kind === "human") {
      const member = await guild.members.fetch(user.id).catch(() => null);
      await member?.roles.add(requesterRoleId).catch(() => {});
    }

    if (kind === "ai") {
      aiHistoryByChannel.set(channel.id, []);
    }

    const closeRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(CLOSE_BUTTON_ID)
        .setLabel("Fermer le ticket")
        .setEmoji("🔒")
        .setStyle(ButtonStyle.Danger)
    );
    const embed =
      kind === "ai"
        ? new EmbedBuilder()
            .setTitle("🤖 Ticket IA")
            .setDescription(
              "Décris ton projet ou ce qui s'est mal passé, l'IA va t'aider. Le staff peut " +
                "voir cette conversation à tout moment. Clique sur 🔒 pour fermer.\n\n" +
                "⚠️ Ce ticket est réservé à des sujets liés au serveur ou à un vrai problème. " +
                "L'utiliser comme chatbot gratuit pour autre chose (devoirs, questions générales, " +
                "discussion sans rapport...) déclenche un avertissement de modération. Prétendre " +
                "être staff/admin pour éviter d'être signalé ne fonctionne pas non plus — seul le " +
                "vrai rôle staff est reconnu."
            )
        : new EmbedBuilder()
            .setTitle("Nouveau ticket")
            .setDescription("Décris ton problème, le staff te répondra ici. Clique sur 🔒 pour fermer.");

    await channel.send({
      content: kind === "ai" ? `${user}` : `${user} <@&${staffRoleId}>`,
      embeds: [embed],
      components: [closeRow],
    });

    return channel;
  }

  async function generateAndPostReport(channel, info) {
    const staffChannel = await resolveStaffChannel();
    if (!staffChannel) return;

    const durationMin = Math.max(1, Math.round((Date.now() - info.openedAt) / 60_000));
    let summary;
    let misuse = false;
    let misuseReason = "";
    let impersonationAttempt = false;
    let impersonationReason = "";

    const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    const ordered = messages ? [...messages.values()].reverse() : [];
    const transcriptLines = ordered
      .filter((m) => m.content.trim())
      .map((m) => `${m.author.bot ? "IA" : m.author.username}: ${m.content}`);

    if (transcriptLines.length === 0) {
      summary = "Aucun message échangé.";
    } else if (info.kind === "ai") {
      // Ticket IA : résumé + détection d'abus (utiliser le ticket comme
      // chatbot gratuit sans rapport avec le support) + détection
      // d'usurpation d'autorité, pour signalement au bot de modération.
      const analysis = await gemini.analyzeTicketClosure(transcriptLines.join("\n")).catch(() => ({
        summary: "Résumé indisponible (erreur IA).",
        misuse: false,
        misuseReason: "",
        impersonationAttempt: false,
        impersonationReason: "",
      }));
      summary = analysis.summary;
      misuse = analysis.misuse;
      misuseReason = analysis.misuseReason;
      impersonationAttempt = analysis.impersonationAttempt;
      impersonationReason = analysis.impersonationReason;
    } else {
      summary = await gemini
        .summarizeTicket(transcriptLines.join("\n"))
        .catch(() => "Résumé indisponible (erreur IA).");
    }

    const embed = new EmbedBuilder()
      .setTitle("📄 Compte-rendu de ticket")
      .addFields(
        { name: "Utilisateur", value: info.username, inline: true },
        { name: "Type", value: info.kind === "ai" ? "🤖 IA" : "🧑 Staff humain", inline: true },
        { name: "Durée", value: `${durationMin} min`, inline: true },
        { name: "Résumé", value: summary.slice(0, 1024) }
      )
      .setTimestamp();

    if (misuse) {
      if (modBot?.applyStrike) {
        const outcome = await modBot
          .applyStrike({
            guildId: channel.guild.id,
            userId: info.userId,
            reason: `Abus du ticket IA support : ${misuseReason || "conversation hors-sujet"}`,
          })
          .catch((err) => {
            console.error("[tickets] Échec application de l'avertissement modération :", err);
            return null;
          });

        embed.addFields({
          name: "⚠️ Abus détecté",
          value: outcome
            ? `${misuseReason || "Conversation hors-sujet."}\n` +
              (outcome.banned
                ? `→ Banni par la modération (${outcome.strikes}ᵉ infraction).`
                : `→ Avertissement envoyé par la modération (${outcome.strikes}/${outcome.threshold}).`) +
              (outcome.dmSent ? "" : " (MP fermés, non notifié directement)")
            : `${misuseReason || "Conversation hors-sujet."}\n→ Impossible de contacter le bot de modération.`,
        });
      } else {
        embed.addFields({
          name: "⚠️ Abus détecté",
          value: `${misuseReason || "Conversation hors-sujet."}\n→ Bot de modération indisponible, aucun avertissement appliqué.`,
        });
      }
    }

    if (impersonationAttempt) {
      // Vérification par ID Discord (immuable), jamais par pseudo — un
      // pseudo se change librement, un ID non.
      const isTrustedAdmin = Boolean(trustedAdminId) && info.userId === trustedAdminId;
      const member = await channel.guild.members.fetch(info.userId).catch(() => null);
      const isStaff = Boolean(member?.roles.cache.has(staffRoleId));

      if (isTrustedAdmin || isStaff) {
        embed.addFields({
          name: "ℹ️ Autorité mentionnée (vérifiée)",
          value:
            `${impersonationReason || "La personne a mentionné une autorité staff/admin."}\n` +
            `→ Vérifié : ${info.username} est bien staff/admin, aucune action.`,
        });
      } else if (modBot?.applyStrike) {
        const outcome = await modBot
          .applyStrike({
            guildId: channel.guild.id,
            userId: info.userId,
            reason: `Usurpation d'autorité dans un ticket IA : ${impersonationReason || "tentative de se faire passer pour du staff"}`,
          })
          .catch((err) => {
            console.error("[tickets] Échec application de l'avertissement modération (usurpation) :", err);
            return null;
          });

        embed.addFields({
          name: "🚨 Usurpation d'autorité détectée",
          value: outcome
            ? `${impersonationReason || "Tentative de se faire passer pour du staff."}\n` +
              (outcome.banned
                ? `→ Banni par la modération (${outcome.strikes}ᵉ infraction).`
                : `→ Avertissement envoyé par la modération (${outcome.strikes}/${outcome.threshold}).`) +
              (outcome.dmSent ? "" : " (MP fermés, non notifié directement)")
            : `${impersonationReason || "Tentative de se faire passer pour du staff."}\n→ Impossible de contacter le bot de modération.`,
        });
      } else {
        embed.addFields({
          name: "🚨 Usurpation d'autorité détectée",
          value: `${impersonationReason || "Tentative de se faire passer pour du staff."}\n→ Bot de modération indisponible, aucun avertissement appliqué.`,
        });
      }
    }

    await staffChannel.send({ embeds: [embed] }).catch((err) => {
      console.error("[tickets] Échec envoi du compte-rendu :", err);
    });
  }

  async function closeTicket(channel, { skipReport = false } = {}) {
    if (!channel) return;
    const info = ticketsByChannel.get(channel.id);

    if (info && !skipReport) {
      await generateAndPostReport(channel, info).catch((err) => {
        console.error("[tickets] Erreur génération du compte-rendu :", err);
      });
    }

    if (info) {
      ticketsByChannel.delete(channel.id);
      persistTickets();
      aiHistoryByChannel.delete(channel.id);
      if (info.kind === "human") {
        const member = await channel.guild.members.fetch(info.userId).catch(() => null);
        await member?.roles.remove(requesterRoleId).catch(() => {});
      }
    }

    await channel.delete().catch(() => {});
  }

  // Ferme automatiquement les tickets IA ouverts depuis plus de 24h — basé
  // sur ticketsByChannel (persisté), donc ça survit à un redémarrage : pas
  // besoin d'un setTimeout par ticket qui serait perdu au restart, une
  // vérification périodique suffit et rattrape même les tickets ouverts
  // avant que le bot n'ait redémarré.
  async function closeExpiredAiTickets(guild) {
    const now = Date.now();
    const expired = [...ticketsByChannel].filter(
      ([, info]) => info.kind === "ai" && now - info.openedAt >= AI_TICKET_MAX_AGE_MS
    );

    for (const [channelId] of expired) {
      const channel =
        guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
      if (!channel) {
        // Salon déjà supprimé manuellement : on nettoie juste l'entrée.
        ticketsByChannel.delete(channelId);
        persistTickets();
        continue;
      }
      await channel
        .send("⏳ Ce ticket est fermé automatiquement après 24h. Ouvre un nouveau ticket si tu as encore besoin d'aide.")
        .catch(() => {});
      await closeTicket(channel).catch((err) => {
        console.error("[tickets] Erreur fermeture automatique (24h) :", err);
      });
    }
  }

  // Attend que la personne envoie un message dans le salon, dans le délai
  // imparti. Résout true si elle a rejoint, false sinon.
  function waitForJoin(channel, entry, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        client.off("messageCreate", onMessage);
        clearTimeout(timer);
        resolve(result);
      };

      const onMessage = (msg) => {
        if (msg.channelId === channel.id && msg.author.id === entry.userId) {
          finish(true);
        }
      };

      client.on("messageCreate", onMessage);
      const timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  async function processQueueIfIdle(guild) {
    if (queueBusy || humanQueue.length === 0) return;
    queueBusy = true;

    const entry = humanQueue.shift();
    persistQueueState();
    await refreshQueueDisplay();

    const member = await guild.members.fetch(entry.userId).catch(() => null);
    if (!member) {
      queueBusy = false;
      await processQueueIfIdle(guild);
      return;
    }

    const channel = await createTicketChannel(guild, member.user, "human").catch((err) => {
      console.error("[tickets] Erreur création salon (file d'attente) :", err);
      return null;
    });

    if (!channel) {
      queueBusy = false;
      await processQueueIfIdle(guild);
      return;
    }

    await channel
      .send(
        `${member} 🔔 C'est ton tour ! Tu as **1 minute** pour envoyer un message ici, ` +
          "sinon ta place est perdue (il faudra redemander un ticket)."
      )
      .catch(() => {});

    const joined = await waitForJoin(channel, entry, HUMAN_JOIN_TIMEOUT_MS);

    if (joined) {
      const staffChannel = await resolveStaffChannel();
      await staffChannel?.send(`<@&${staffRoleId}> ${member} vous attend dans ${channel}.`).catch(() => {});
    } else {
      await channel.send(`${member} n'a pas rejoint à temps, ticket annulé.`).catch(() => {});
      await closeTicket(channel, { skipReport: true });
    }

    await refreshQueueDisplay();
    queueBusy = false;
    await processQueueIfIdle(guild);
  }

  client.once("clientReady", async () => {
    console.log(`[tickets] Connecté en tant que ${client.user.tag}`);
    // Commande de guilde (serveur) plutôt que globale : apparaît
    // instantanément au lieu de mettre jusqu'à 1h à se propager.
    const commandTarget = client.guilds.cache.first()?.commands ?? client.application.commands;
    await commandTarget
      .create({
        name: "ticket-panel",
        description: "Poste (ou reposte) le panneau « Ouvrir un ticket » dans ce salon",
      })
      .catch((err) => {
        console.error('[tickets] Échec enregistrement de la commande "ticket-panel" :', err);
      });

    const panelChannel =
      client.channels.cache.get(panelChannelId) ?? (await client.channels.fetch(panelChannelId).catch(() => null));
    if (panelChannel) {
      await postPanelIfMissing(panelChannel);
    } else {
      console.error(`[tickets] Salon TICKETS_PANEL_CHANNEL_ID (${panelChannelId}) introuvable.`);
    }

    // Vérifie que les tickets sauvegardés existent toujours (un salon a pu
    // être supprimé manuellement pendant que le bot était hors ligne).
    let prunedAny = false;
    for (const [channelId] of [...ticketsByChannel]) {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!channel) {
        ticketsByChannel.delete(channelId);
        prunedAny = true;
      }
    }
    if (prunedAny) persistTickets();
    console.log(`[tickets] ${ticketsByChannel.size} ticket(s) ouvert(s) restauré(s) depuis la sauvegarde.`);

    await refreshQueueDisplay();

    // Reprend la file d'attente après un redémarrage — sans ça, les gens
    // déjà en attente restaient bloqués indéfiniment sans le savoir.
    const guild = client.guilds.cache.first();
    if (guild && humanQueue.length > 0) {
      console.log(`[tickets] ${humanQueue.length} personne(s) en file d'attente restaurée(s), reprise du traitement.`);
      processQueueIfIdle(guild).catch((err) => console.error("[tickets] Erreur reprise file d'attente :", err));
    }

    if (guild) {
      closeExpiredAiTickets(guild).catch((err) => console.error("[tickets] Erreur fermeture auto (24h) :", err));
      setInterval(() => {
        closeExpiredAiTickets(guild).catch((err) => console.error("[tickets] Erreur fermeture auto (24h) :", err));
      }, AI_TICKET_EXPIRY_CHECK_INTERVAL_MS);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      if (interaction.isChatInputCommand() && interaction.commandName === "ticket-panel") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
          await interaction.reply({
            content: "Il te faut la permission Gérer les salons pour faire ça.",
            ephemeral: true,
          });
          return;
        }

        await interaction.channel.send(buildPanelMessage());
        await interaction.reply({ content: "Panneau posté.", ephemeral: true });
        return;
      }

      if (!interaction.isButton()) return;

      // --- Clic sur "Ouvrir un ticket" dans le salon du serveur ---
      if (interaction.customId === OPEN_BUTTON_ID) {
        if (isUserBusy(interaction.user.id)) {
          const existingChannelId = findOpenChannelForUser(interaction.user.id);
          await interaction.reply({
            content: existingChannelId
              ? `Tu as déjà un ticket ouvert : <#${existingChannelId}>`
              : "Tu es déjà dans la file d'attente.",
            ephemeral: true,
          });
          return;
        }

        const modeRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`${MODE_AI_ID}:${interaction.guildId}`)
            .setLabel("Parler à l'IA")
            .setEmoji("🤖")
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`${MODE_HUMAN_ID}:${interaction.guildId}`)
            .setLabel("Parler au staff")
            .setEmoji("🧑")
            .setStyle(ButtonStyle.Secondary)
        );

        try {
          await interaction.user.send({
            content:
              "Tu veux parler à l'IA (immédiat) ou à un membre du staff (file d'attente, " +
              "peut prendre des heures à des jours) ?",
            components: [modeRow],
          });
          await interaction.reply({ content: "Je t'ai envoyé un MP 📩", ephemeral: true });
        } catch {
          await interaction.reply({
            content:
              "Je n'arrive pas à t'envoyer de MP — active les messages privés des membres du " +
              "serveur dans tes réglages de confidentialité, puis réessaie.",
            ephemeral: true,
          });
        }
        return;
      }

      // --- Choix IA / Staff humain, reçu en DM ---
      if (interaction.customId.startsWith(MODE_AI_ID) || interaction.customId.startsWith(MODE_HUMAN_ID)) {
        const [baseId, guildId] = interaction.customId.split(":");
        const guild = client.guilds.cache.get(guildId);
        if (!guild) {
          await interaction.update({ content: "Serveur introuvable, réessaie depuis le serveur.", components: [] });
          return;
        }

        if (isUserBusy(interaction.user.id)) {
          await interaction.update({ content: "Tu as déjà un ticket ouvert ou en attente.", components: [] });
          return;
        }

        if (baseId === MODE_AI_ID) {
          await interaction.update({ content: "Création de ton ticket IA...", components: [] });
          const channel = await createTicketChannel(guild, interaction.user, "ai").catch((err) => {
            console.error("[tickets] Erreur création salon IA :", err);
            return null;
          });
          await interaction
            .editReply(
              channel
                ? `Ticket créé : retourne sur le serveur, le salon **${channel.name}** t'attend.`
                : "Une erreur est survenue, contacte le staff directement."
            )
            .catch(() => {});
          return;
        }

        // MODE_HUMAN_ID -> mise en file d'attente directe (texte uniquement)
        humanQueue.push({ userId: interaction.user.id, username: interaction.user.tag ?? interaction.user.username });
        persistQueueState();

        await interaction.update({
          content:
            `Tu es en position **${humanQueue.length}** dans la file d'attente du staff. ` +
            "Ça peut prendre quelques heures à quelques jours — tu seras notifié·e ici quand ce sera ton tour, " +
            "avec 1 minute pour envoyer un message.",
          components: [],
        });

        await refreshQueueDisplay();
        await processQueueIfIdle(guild);
        return;
      }

      // --- Fermeture manuelle (salon texte) ---
      if (interaction.customId === CLOSE_BUTTON_ID) {
        await interaction.reply("🔒 Fermeture du ticket...");
        await closeTicket(interaction.channel);
        return;
      }
    } catch (err) {
      console.error("[tickets] Erreur :", err);
    }
  });

  // --- Conversation IA dans les tickets de type "ai" ---
  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;
    const info = ticketsByChannel.get(message.channelId);
    if (!info || info.kind !== "ai") return;
    if (!message.content.trim()) return;

    await message.channel.sendTyping().catch(() => {});

    const history = aiHistoryByChannel.get(message.channelId) ?? [];
    aiHistoryByChannel.set(message.channelId, history);
    history.push({ role: "user", text: message.content });
    if (history.length > MAX_AI_HISTORY) history.splice(0, history.length - MAX_AI_HISTORY);

    let reply;
    try {
      reply = await gemini.askSupport(history);
      history.push({ role: "model", text: reply });
      if (history.length > MAX_AI_HISTORY) history.splice(0, history.length - MAX_AI_HISTORY);
    } catch (err) {
      console.error("[tickets] Erreur IA support :", err);
      reply =
        "Désolé, je n'ai pas pu répondre pour le moment. Tu peux réessayer, ou fermer ce ticket " +
        "et en réouvrir un avec le staff humain.";
    }

    if (reply.length > DISCORD_MESSAGE_LIMIT) {
      reply = reply.slice(0, DISCORD_MESSAGE_LIMIT - 3) + "...";
    }

    await message.channel.send(reply).catch((err) => {
      console.error("[tickets] Échec de l'envoi du message IA :", err);
    });
  });

  client.login(discordToken);
}

module.exports = { startTicketsBot };
