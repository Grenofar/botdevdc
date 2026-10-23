"use strict";

const {
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");
const { GeminiClient } = require("./gemini");

const STATE_FILE = "tickets-state.json";
const QUEUE_FILE = "tickets-queue.json";
const COOLDOWN_FILE = "tickets-cooldown.json";

const OPEN_BUTTON_ID = "tickets_open";
const CLOSE_MEETING_ID = "tickets_close_meeting";
const RDV_PICK_ID = "tickets_rdv_pick";
const RDV_DAY_PREFIX = "tickets_rdv_day";
const RDV_HOUR_PREFIX = "tickets_rdv_hour";

const PANEL_TITLE = "🎫 Support";
const QUEUE_TITLE = "📋 File d'attente — tickets";
const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_INTAKE_HISTORY = 30;
const TICKET_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000; // 3 jours, pour ne pas saturer le forfait Gemini
const APPOINTMENT_CHECK_INTERVAL_MS = 60 * 1000;
const APPOINTMENT_JOIN_TIMEOUT_MS = 10 * 60 * 1000;
const RDV_DAYS_AHEAD = 6; // propose aujourd'hui + 6 jours
const RDV_HOUR_START = 9;
const RDV_HOUR_END = 23;

function buildPanelMessage() {
  const embed = new EmbedBuilder()
    .setTitle(PANEL_TITLE)
    .setDescription(
      "Clique ci-dessous pour prendre un ticket. Un fil privé s'ouvre, et une IA te pose " +
        "quelques questions pour comprendre ta situation avant de juger si un admin doit " +
        "intervenir.\n\n⚠️ **Ce ticket est analysé par une IA.**\n⏳ Limite : 1 ticket tous les " +
        "3 jours par personne."
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(OPEN_BUTTON_ID).setLabel("Prendre un ticket").setEmoji("🎫").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

// Jours proposés pour le RDV : toujours relatifs à "maintenant" au moment où
// le menu est construit (pas un message statique édité périodiquement) —
// ça suffit à donner des créneaux toujours à jour sans tâche de fond.
function buildDayOptions() {
  const now = new Date();
  const options = [];
  for (let i = 0; i <= RDV_DAYS_AHEAD; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const label =
      i === 0 ? "Aujourd'hui" : i === 1 ? "Demain" : d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    options.push({ label: label.slice(0, 100), value: iso });
  }
  return options;
}

function buildHourOptions(dayISO) {
  const now = new Date();
  const isToday = dayISO === now.toISOString().slice(0, 10);
  const options = [];
  for (let h = RDV_HOUR_START; h <= RDV_HOUR_END; h++) {
    if (isToday && h <= now.getHours()) continue;
    options.push({ label: `${h}h00`, value: String(h) });
  }
  if (options.length === 0) {
    options.push({ label: "Aucun créneau restant ce jour-là", value: "none" });
  }
  return options.slice(0, 25);
}

// Tickets partage le même compte Discord (même Client, même token) que la
// modération — pas d'application Discord séparée. `modBot` est ce que
// `startModerationBot()` renvoie ; sans lui il n'y a littéralement aucun
// client sur lequel attacher quoi que ce soit.
function startTicketsBot(modBot) {
  if (!modBot?.client) {
    console.log("[tickets] Bot de modération indisponible — bot de tickets désactivé (même compte Discord, pas de token séparé).");
    return;
  }

  let staffRoleId, panelChannelId, staffChannelId, geminiApiKey;
  try {
    staffRoleId = requireEnv("TICKETS_STAFF_ROLE_ID");
    panelChannelId = requireEnv("TICKETS_PANEL_CHANNEL_ID");
    staffChannelId = requireEnv("TICKETS_STAFF_CHANNEL_ID");
    geminiApiKey = requireEnv("GEMINI_API_KEY");
  } catch (err) {
    console.error(`[tickets] ${err.message} — bot de tickets désactivé.`);
    return;
  }
  const categoryId = process.env.TICKETS_CATEGORY_ID || null;
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const gemini = new GeminiClient(geminiApiKey, geminiModel);

  // Fils de ticket en cours d'entretien avec l'IA — non persisté (comme
  // l'historique IA de l'ancien système) : un ticket en plein entretien
  // perdu au redémarrage est un cas limite acceptable, contrairement à la
  // liste d'attente ci-dessous qui, elle, doit survivre.
  /** @type {Map<string, {userId: string, username: string, history: {role: "user"|"model", text: string}[]}>} */
  const intakeByThread = new Map();

  const ticketsState = loadJSON(STATE_FILE, { panelMessageId: null, queueMessageId: null });
  function persistTicketsState() {
    saveJSON(STATE_FILE, ticketsState);
  }

  /** @type {{ticketId: string, userId: string, username: string, summary: string, severity: number, preferredMode: "voice"|"text", createdAt: number, scheduledAt: number|null, meetingChannelId: string|null, awaitingJoinSince: number|null}[]} */
  let queueEntries = loadJSON(QUEUE_FILE, []);
  function persistQueue() {
    saveJSON(QUEUE_FILE, queueEntries);
  }
  function removeFromQueue(ticketId) {
    queueEntries = queueEntries.filter((e) => e.ticketId !== ticketId);
    persistQueue();
  }

  const cooldownByUser = new Map(Object.entries(loadJSON(COOLDOWN_FILE, {})));
  function persistCooldown() {
    saveJSON(COOLDOWN_FILE, Object.fromEntries(cooldownByUser));
  }
  function remainingCooldownMs(userId) {
    const last = cooldownByUser.get(userId);
    if (!last) return 0;
    return Math.max(0, TICKET_COOLDOWN_MS - (Date.now() - last));
  }

  function isUserBusy(userId) {
    for (const intake of intakeByThread.values()) {
      if (intake.userId === userId) return true;
    }
    return queueEntries.some((e) => e.userId === userId);
  }

  function isStaff(interaction) {
    return Boolean(interaction.member?.roles.cache.has(staffRoleId));
  }

  // Le client de modération a déjà tous les intents dont tickets a besoin
  // (Guilds, GuildMessages, MessageContent, GuildVoiceStates) — rien à
  // ajouter. `.once`/`.on` supportent plusieurs listeners indépendants sur
  // le même événement, donc attacher les nôtres ici n'écrase rien de ce
  // que moderation-bot.js y a déjà mis.
  const client = modBot.client;

  async function ensurePanelPosted(channel) {
    if (ticketsState.panelMessageId) {
      const existing = await channel.messages.fetch(ticketsState.panelMessageId).catch(() => null);
      if (existing) return;
    }
    const sent = await channel.send(buildPanelMessage()).catch((err) => {
      console.error("[tickets] Impossible de poster le panneau automatiquement :", err);
      return null;
    });
    if (sent) {
      ticketsState.panelMessageId = sent.id;
      persistTicketsState();
    }
  }

  function buildQueueMessage() {
    const embed = new EmbedBuilder().setTitle(QUEUE_TITLE);
    if (queueEntries.length === 0) {
      embed.setDescription("Personne en attente actuellement.");
      return { embeds: [embed], components: [] };
    }

    // Tri croissant par gravité : le plus grave (5) se retrouve en bas du
    // message, le moins grave (1) en haut — demandé tel quel.
    const sorted = [...queueEntries].sort((a, b) => a.severity - b.severity);
    const lines = sorted.map((e) => {
      const when = e.scheduledAt
        ? `📅 ${new Date(e.scheduledAt).toLocaleString("fr-FR")}`
        : e.meetingChannelId
          ? `⏳ en attente dans <#${e.meetingChannelId}>`
          : "pas encore planifié";
      return `**${e.username}** — gravité **${e.severity}/5** — ${when}\n> ${e.summary}`;
    });
    embed.setDescription(lines.join("\n\n"));

    const unscheduled = sorted.filter((e) => !e.scheduledAt && !e.meetingChannelId);
    const components = [];
    if (unscheduled.length > 0) {
      components.push(
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(RDV_PICK_ID)
            .setPlaceholder("Planifier un rendez-vous pour...")
            .addOptions(
              unscheduled.slice(0, 25).map((e) => ({ label: `${e.username} (gravité ${e.severity})`.slice(0, 100), value: e.ticketId }))
            )
        )
      );
    }
    return { embeds: [embed], components };
  }

  async function refreshQueueDisplay() {
    const staffChannel =
      client.channels.cache.get(staffChannelId) ??
      (await client.channels.fetch(staffChannelId).catch((err) => {
        console.error(`[tickets] Salon TICKETS_STAFF_CHANNEL_ID (${staffChannelId}) inaccessible : ${err.message}`);
        return null;
      }));
    if (!staffChannel) return;

    const payload = buildQueueMessage();
    if (ticketsState.queueMessageId) {
      const existing = await staffChannel.messages.fetch(ticketsState.queueMessageId).catch(() => null);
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
      ticketsState.queueMessageId = sent.id;
      persistTicketsState();
    }
  }

  async function createMeetingChannel(guild, entry) {
    const isVoice = entry.preferredMode === "voice";
    const accessPerms = isVoice
      ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.SendMessages]
      : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];

    const channel = await guild.channels
      .create({
        name: `${isVoice ? "🔊" : "💬"}-rdv-${entry.username}`.slice(0, 90),
        type: isVoice ? ChannelType.GuildVoice : ChannelType.GuildText,
        parent: categoryId,
        permissionOverwrites: [
          { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
          { id: entry.userId, allow: accessPerms },
          { id: staffRoleId, allow: accessPerms },
        ],
      })
      .catch((err) => {
        console.error("[tickets] Échec création du salon de rendez-vous :", err);
        return null;
      });
    if (!channel) return null;

    entry.meetingChannelId = channel.id;
    entry.awaitingJoinSince = Date.now();
    persistQueue();

    const closeRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(CLOSE_MEETING_ID).setLabel("Fermer").setEmoji("🔒").setStyle(ButtonStyle.Danger)
    );
    await channel
      .send({
        content:
          `<@${entry.userId}> <@&${staffRoleId}> C'est l'heure du rendez-vous ! Tu as **10 minutes** pour ` +
          `${isVoice ? "rejoindre ce salon vocal" : "écrire ici"}, sinon le rendez-vous est annulé.`,
        components: [closeRow],
      })
      .catch(() => {});

    return channel;
  }

  async function handleMeetingJoined(entry) {
    removeFromQueue(entry.ticketId);
    await refreshQueueDisplay();
  }

  async function cancelMissedAppointment(guild, entry) {
    const channel =
      guild.channels.cache.get(entry.meetingChannelId) ?? (await guild.channels.fetch(entry.meetingChannelId).catch(() => null));
    await channel?.delete().catch(() => {});
    removeFromQueue(entry.ticketId);
    await refreshQueueDisplay();

    const user = await client.users.fetch(entry.userId).catch(() => null);
    await user
      ?.send(
        `⏳ Tu as manqué ton rendez-vous de ticket sur **${guild.name}** — il a été annulé. ` +
          "Tu pourras reprendre un ticket après le délai habituel."
      )
      .catch(() => {});

    if (modBot?.applyStrike) {
      await modBot
        .applyStrike({
          guildId: guild.id,
          userId: entry.userId,
          reason: "Rendez-vous de ticket manqué (absence dans les 10 minutes).",
        })
        .catch((err) => console.error("[tickets] Échec avertissement (rdv manqué) :", err));
    }
  }

  // Vérifie toutes les minutes : crée le salon de rendez-vous à l'heure
  // prévue, et annule ceux où personne ne s'est présenté dans les 10 min.
  // Basé sur l'état persisté (queueEntries), pas un setTimeout par ticket —
  // survit à un redémarrage pile pendant l'attente.
  async function checkSchedule(guild) {
    const now = Date.now();
    for (const entry of [...queueEntries]) {
      if (entry.scheduledAt && !entry.meetingChannelId && now >= entry.scheduledAt) {
        await createMeetingChannel(guild, entry);
        await refreshQueueDisplay();
        continue;
      }
      if (entry.meetingChannelId && entry.awaitingJoinSince && now - entry.awaitingJoinSince >= APPOINTMENT_JOIN_TIMEOUT_MS) {
        await cancelMissedAppointment(guild, entry);
      }
    }
  }

  client.once("clientReady", async () => {
    console.log(`[tickets] Connecté en tant que ${client.user.tag}`);

    const panelChannel =
      client.channels.cache.get(panelChannelId) ?? (await client.channels.fetch(panelChannelId).catch(() => null));
    if (panelChannel) {
      await ensurePanelPosted(panelChannel);
      // Donne au staff l'accès à tous les fils de ce salon (y compris
      // privés) sans avoir à être ajouté individuellement à chacun — même
      // pattern que chat-bot.js pour ses fils privés.
      await panelChannel.permissionOverwrites.edit(staffRoleId, { ManageThreads: true }).catch((err) => {
        console.error("[tickets] Échec attribution accès staff aux fils (permission Gérer les rôles manquante ?) :", err.message);
      });
    } else {
      console.error(`[tickets] Salon TICKETS_PANEL_CHANNEL_ID (${panelChannelId}) introuvable.`);
    }

    await refreshQueueDisplay();

    const guild = client.guilds.cache.first();
    if (guild) {
      checkSchedule(guild).catch((err) => console.error("[tickets] Erreur vérification RDV :", err));
      setInterval(() => {
        checkSchedule(guild).catch((err) => console.error("[tickets] Erreur vérification RDV :", err));
      }, APPOINTMENT_CHECK_INTERVAL_MS);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      if (interaction.isButton() && interaction.customId === OPEN_BUTTON_ID) {
        const remaining = remainingCooldownMs(interaction.user.id);
        if (remaining > 0) {
          const hours = Math.ceil(remaining / 3_600_000);
          await interaction.reply({
            content: `Tu as déjà pris un ticket récemment — réessaie dans environ ${hours}h.`,
            ephemeral: true,
          });
          return;
        }
        if (isUserBusy(interaction.user.id)) {
          await interaction.reply({ content: "Tu as déjà un ticket en cours ou en attente.", ephemeral: true });
          return;
        }

        const thread = await interaction.channel.threads
          .create({
            name: `ticket-${interaction.user.username}`.slice(0, 90),
            type: ChannelType.PrivateThread,
            invitable: false,
            reason: `Ticket ouvert par ${interaction.user.tag ?? interaction.user.username}`,
          })
          .catch((err) => {
            console.error("[tickets] Échec création du fil de ticket :", err);
            return null;
          });

        if (!thread) {
          await interaction.reply({ content: "Une erreur est survenue, réessaie plus tard.", ephemeral: true });
          return;
        }

        await thread.members.add(interaction.user.id).catch(() => {});
        cooldownByUser.set(interaction.user.id, Date.now());
        persistCooldown();
        intakeByThread.set(thread.id, {
          userId: interaction.user.id,
          username: interaction.user.tag ?? interaction.user.username,
          history: [],
        });

        await thread
          .send(
            `${interaction.user} ⚠️ **Ce ticket est analysé par une IA.** Décris ta situation, elle va te poser ` +
              "des questions pour tout comprendre avant de juger si un admin doit intervenir."
          )
          .catch(() => {});

        await interaction.reply({ content: `Ton ticket est ouvert : ${thread}`, ephemeral: true });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === RDV_PICK_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const ticketId = interaction.values[0];
        const entry = queueEntries.find((e) => e.ticketId === ticketId);
        if (!entry) {
          await interaction.reply({ content: "Ce ticket n'est plus dans la liste.", ephemeral: true });
          return;
        }
        const daySelect = new StringSelectMenuBuilder()
          .setCustomId(`${RDV_DAY_PREFIX}:${ticketId}`)
          .setPlaceholder("Choisis un jour")
          .addOptions(buildDayOptions());
        await interaction.reply({
          content: `Planification du rendez-vous pour **${entry.username}** — étape 1/2 : choisis un jour.`,
          components: [new ActionRowBuilder().addComponents(daySelect)],
          ephemeral: true,
        });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId.startsWith(`${RDV_DAY_PREFIX}:`)) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const ticketId = interaction.customId.slice(RDV_DAY_PREFIX.length + 1);
        const dayISO = interaction.values[0];
        const hourSelect = new StringSelectMenuBuilder()
          .setCustomId(`${RDV_HOUR_PREFIX}:${ticketId}:${dayISO}`)
          .setPlaceholder("Choisis une heure")
          .addOptions(buildHourOptions(dayISO));
        await interaction.update({
          content: `Planification du rendez-vous — étape 2/2 : choisis une heure (${dayISO}).`,
          components: [new ActionRowBuilder().addComponents(hourSelect)],
        });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId.startsWith(`${RDV_HOUR_PREFIX}:`)) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const [, ticketId, dayISO] = interaction.customId.split(":");
        const hourValue = interaction.values[0];
        if (hourValue === "none") {
          await interaction.update({ content: "Aucun créneau ce jour-là, relance la planification.", components: [] });
          return;
        }

        const entry = queueEntries.find((e) => e.ticketId === ticketId);
        if (!entry) {
          await interaction.update({ content: "Ce ticket n'est plus dans la liste.", components: [] });
          return;
        }

        const scheduledDate = new Date(`${dayISO}T${hourValue.padStart(2, "0")}:00:00`);
        entry.scheduledAt = scheduledDate.getTime();
        persistQueue();
        await refreshQueueDisplay();

        await interaction.update({
          content: `✅ Rendez-vous fixé pour **${entry.username}** le ${scheduledDate.toLocaleString("fr-FR")}.`,
          components: [],
        });

        const user = await client.users.fetch(entry.userId).catch(() => null);
        await user
          ?.send(
            `📅 Ton rendez-vous de ticket sur **${interaction.guild.name}** est fixé au ` +
              `**${scheduledDate.toLocaleString("fr-FR")}**. Un salon sera créé à ce moment-là, tu auras ` +
              "10 minutes pour t'y présenter."
          )
          .catch(() => {});
        return;
      }

      if (interaction.isButton() && interaction.customId === CLOSE_MEETING_ID) {
        const entry = queueEntries.find((e) => e.meetingChannelId === interaction.channelId);
        const allowed = (entry && entry.userId === interaction.user.id) || isStaff(interaction);
        if (!allowed) {
          await interaction.reply({ content: "Tu ne peux pas fermer ce salon.", ephemeral: true });
          return;
        }
        if (entry) removeFromQueue(entry.ticketId);
        await interaction.reply("🔒 Fermeture...");
        await interaction.channel.delete().catch(() => {});
        await refreshQueueDisplay();
        return;
      }
    } catch (err) {
      console.error("[tickets] Erreur interaction :", err);
      const payload = { content: "Une erreur est survenue.", ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  client.on("voiceStateUpdate", (oldState, newState) => {
    const entry = queueEntries.find(
      (e) =>
        e.preferredMode === "voice" &&
        e.meetingChannelId === newState.channelId &&
        e.awaitingJoinSince &&
        e.userId === newState.member?.id
    );
    if (entry) {
      entry.awaitingJoinSince = null;
      handleMeetingJoined(entry).catch((err) => console.error("[tickets] Erreur confirmation présence vocal :", err));
    }
  });

  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;

    // --- Quelqu'un se présente dans son salon de rendez-vous texte ---
    const meetingEntry = queueEntries.find(
      (e) =>
        e.preferredMode === "text" &&
        e.meetingChannelId === message.channelId &&
        e.awaitingJoinSince &&
        e.userId === message.author.id
    );
    if (meetingEntry) {
      meetingEntry.awaitingJoinSince = null;
      await handleMeetingJoined(meetingEntry);
      return;
    }

    // --- Entretien IA dans un fil de ticket ---
    const intake = intakeByThread.get(message.channelId);
    if (!intake || intake.userId !== message.author.id) return;
    if (!message.content.trim()) return;

    await message.channel.sendTyping().catch(() => {});

    intake.history.push({ role: "user", text: message.content });
    if (intake.history.length > MAX_INTAKE_HISTORY) intake.history.splice(0, intake.history.length - MAX_INTAKE_HISTORY);

    let analysis;
    try {
      analysis = await gemini.analyzeTicketIntake(intake.history);
    } catch (err) {
      // Gemini indisponible/quota dépassé : on n'abandonne pas la personne
      // sans réponse, on escalade directement par sécurité.
      console.error("[tickets] Erreur IA intake, escalade par sécurité :", err);
      analysis = {
        done: true,
        reply: "Je n'arrive pas à analyser ta demande pour le moment — je transmets directement ton ticket au staff par sécurité.",
        summary: "Analyse IA indisponible (erreur ou quota dépassé) — escaladé automatiquement par sécurité.",
        severity: 3,
        isMisuse: false,
        misuseReason: "",
        needsAdmin: true,
        preferredMode: "text",
      };
    }

    intake.history.push({ role: "model", text: analysis.reply });
    if (intake.history.length > MAX_INTAKE_HISTORY) intake.history.splice(0, intake.history.length - MAX_INTAKE_HISTORY);

    let reply = analysis.reply || "...";
    if (reply.length > DISCORD_MESSAGE_LIMIT) reply = reply.slice(0, DISCORD_MESSAGE_LIMIT - 3) + "...";
    await message.channel.send(reply).catch((err) => console.error("[tickets] Échec envoi message intake :", err));

    if (!analysis.done) return;

    intakeByThread.delete(message.channelId);

    if (analysis.isMisuse) {
      if (modBot?.applyStrike) {
        await modBot
          .applyStrike({
            guildId: message.guild.id,
            userId: intake.userId,
            reason: `Abus du système de tickets : ${analysis.misuseReason || "usage hors-sujet"}`,
          })
          .catch((err) => console.error("[tickets] Échec avertissement (abus ticket) :", err));
      }
      await message.channel.send("🔒 Ticket fermé.").catch(() => {});
      await message.channel.setArchived(true, "Ticket clos (abus détecté)").catch(() => {});
      return;
    }

    if (!analysis.needsAdmin) {
      await message.channel.send("🔒 Ticket résolu, il se ferme automatiquement.").catch(() => {});
      await message.channel.setArchived(true, "Ticket résolu par l'IA").catch(() => {});
      return;
    }

    queueEntries.push({
      ticketId: message.channelId,
      userId: intake.userId,
      username: intake.username,
      summary: analysis.summary || "(pas de résumé)",
      severity: analysis.severity,
      preferredMode: analysis.preferredMode,
      createdAt: Date.now(),
      scheduledAt: null,
      meetingChannelId: null,
      awaitingJoinSince: null,
    });
    persistQueue();
    await refreshQueueDisplay();

    await message.channel.send("✅ Tu as été ajouté·e à la liste d'attente, le staff va te proposer un rendez-vous.").catch(() => {});
    await message.channel.setArchived(true, "Intake terminé, en liste d'attente").catch(() => {});
  });

  // Pas de client.login() ici : c'est index.js qui le fait, une fois que
  // moderation-bot.js et tickets-bot.js ont tous les deux fini d'attacher
  // leurs listeners sur ce client partagé.
}

module.exports = { startTicketsBot };
