"use strict";

const {
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
} = require("discord.js");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");
const { GeminiClient } = require("./gemini");

const STATE_FILE = "tickets-state.json";
const OPEN_FILE = "tickets-open.json";
const COOLDOWN_FILE = "tickets-cooldown.json";

const OPEN_BUTTON_ID = "tickets_open";
const MODE_AI_ID = "tickets_mode_ai";
const MODE_NOAI_ID = "tickets_mode_noai";
const NOAI_MODAL_ID = "tickets_noai_modal";
const NOAI_INPUT_ID = "tickets_noai_input";
const CLOSE_TICKET_ID = "tickets_close";

// Panneau staff : choisir un ticket ouvert, puis le fermer et/ou lever le
// délai entre deux tickets de la personne. Les boutons d'action portent
// "<salon>:<membre>" dans leur customId pour fonctionner même si le ticket
// a été fermé entre-temps.
const STAFF_MANAGE_ID = "tickets_staff_manage";
const STAFF_PICK_ID = "tickets_staff_pick";
const STAFF_CLOSE_PREFIX = "tickets_staff_close:";
const STAFF_COOLDOWN_PREFIX = "tickets_staff_cd:";
const STAFF_BOTH_PREFIX = "tickets_staff_both:";
// Le bouton "Avertissements" réutilise l'ID géré par moderation-bot.js (même
// client Discord partagé) : la logique vit à un seul endroit.
const WARN_OPEN_ID = "mod_warn_open";
const STAFF_CD_USER_ID = "tickets_staff_cd_user";
const STAFF_CD_SEARCH_ID = "tickets_staff_cd_search";
const STAFF_CD_MODAL_ID = "tickets_staff_cd_modal";
const STAFF_CD_INPUT_ID = "tickets_staff_cd_input";
const STAFF_CD_PICK_ID = "tickets_staff_cd_pick";
const STAFF_PANEL_TITLE = "🛠️ Gestion des tickets";
const STAFF_PANEL_MAX_LINES = 15;
// Incrémenter ce numéro vide une fois le salon staff au prochain démarrage,
// puis reposte le panneau (liste des tickets + sélecteur de membre).
const STAFF_WIPE_VERSION = 1;

const PANEL_TITLE = "🎫 Support";
const USER_ROLE_NAME = "Ticket user";
const CATEGORY_NAME = "🎫 Tickets";
const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_INTAKE_HISTORY = 30;
const TICKET_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 jour, pour ne pas saturer le forfait Gemini
// Incrémenter ce numéro réinitialise une fois tous les tickets actifs et les délais au prochain démarrage.
const RESET_VERSION = 1;

const NOT_PRIORITY_NOTICE =
  "⚠️ **Ce ticket n'est pas prioritaire.** Le staff le traitera quand il sera disponible, " +
  "sans ordre garanti — inutile de relancer ou de ping, ça ne le fera pas passer devant.";

function buildPanelMessage(aiEnabled) {
  const intro = aiEnabled
    ? "Clique ci-dessous pour prendre un ticket. Un fil privé s'ouvre : tu peux soit passer par une IA " +
      "qui te pose quelques questions pour comprendre ta situation, soit tout expliquer directement " +
      "sans IA.\n\nSi un admin doit intervenir, tu reçois un **salon textuel privé** avec le staff.\n\n"
    : "Clique ci-dessous pour prendre un ticket. Un fil privé s'ouvre : décris-y ton problème et tu " +
      "reçois un **salon textuel privé** avec le staff.\n\n";
  const embed = new EmbedBuilder()
    .setTitle(PANEL_TITLE)
    .setDescription(
      intro +
        "⚠️ **Un ticket n'est jamais prioritaire** — le staff répond quand il peut.\n" +
        (aiEnabled ? "⚠️ Si tu passes par l'IA, la conversation est analysée par une IA.\n" : "") +
        "⏳ Limite : 1 ticket par jour et par personne."
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(OPEN_BUTTON_ID).setLabel("Prendre un ticket").setEmoji("🎫").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

function buildStaffPanelMessage(openTickets = []) {
  let list;
  if (openTickets.length === 0) {
    list = "_Aucun ticket ouvert._";
  } else {
    const shown = openTickets.slice(0, STAFF_PANEL_MAX_LINES);
    list = shown
      .map((t) => {
        const sev = t.severity ? ` — gravité ${t.severity}/5` : t.viaAi ? "" : " — sans IA";
        return `• <#${t.channelId}> — <@${t.userId}>${sev} — <t:${Math.floor(t.createdAt / 1000)}:R>`;
      })
      .join("\n");
    if (openTickets.length > shown.length) list += `\n… et ${openTickets.length - shown.length} autre(s).`;
  }

  const embed = new EmbedBuilder()
    .setTitle(STAFF_PANEL_TITLE)
    .setDescription(
      `**Tickets ouverts (${openTickets.length})**\n${list}\n\n` +
        "🛠️ **Gérer les tickets ouverts** : choisir un ticket, puis le fermer et/ou lever le délai de la personne.\n" +
        "⚠️ **Avertissements** : voir, ajouter ou retirer les avertissements d'un membre (ban à 3).\n" +
        "⏱️ **Lever le délai d'un membre** : n'importe quel membre du serveur, même s'il n'a jamais pris de ticket. " +
        "Tape son pseudo dans le menu ci-dessous, ou utilise **Chercher un membre** (pseudo ou ID)."
    );
  const buttonRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(STAFF_MANAGE_ID).setLabel("Gérer les tickets ouverts").setEmoji("🛠️").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(STAFF_CD_SEARCH_ID).setLabel("Chercher un membre").setEmoji("🔎").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(WARN_OPEN_ID).setLabel("Avertissements").setEmoji("⚠️").setStyle(ButtonStyle.Secondary)
  );
  const userRow = new ActionRowBuilder().addComponents(
    new UserSelectMenuBuilder()
      .setCustomId(STAFF_CD_USER_ID)
      .setPlaceholder("Lever le délai d'un membre du serveur…")
      .setMinValues(1)
      .setMaxValues(1)
  );
  return { embeds: [embed], components: [buttonRow, userRow] };
}

function buildModeChoiceRow(aiEnabled) {
  if (!aiEnabled) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(MODE_NOAI_ID).setLabel("Décrire mon problème").setEmoji("✍️").setStyle(ButtonStyle.Primary)
    );
  }
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(MODE_AI_ID).setLabel("Passer par l'IA").setEmoji("🤖").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(MODE_NOAI_ID).setLabel("Sans IA").setEmoji("⏭️").setStyle(ButtonStyle.Secondary)
  );
}

function sanitizeChannelName(name) {
  const cleaned = String(name).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return `ticket-${cleaned || "membre"}`.slice(0, 90);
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

  let staffRoleId, panelChannelId;
  try {
    staffRoleId = requireEnv("TICKETS_STAFF_ROLE_ID");
    panelChannelId = requireEnv("TICKETS_PANEL_CHANNEL_ID");
  } catch (err) {
    console.error(`[tickets] ${err.message} — bot de tickets désactivé.`);
    return;
  }
  // Optionnels : le rôle "Ticket user" et la catégorie sont créés
  // automatiquement s'ils ne sont pas fournis ; le salon staff n'est qu'une
  // notification (plus de file d'attente ni de rendez-vous).
  const configuredUserRoleId = process.env.TICKETS_USER_ROLE_ID || null;
  const configuredCategoryId = process.env.TICKETS_CATEGORY_ID || null;
  const staffChannelId = process.env.TICKETS_STAFF_CHANNEL_ID || null;
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  // Optionnelle : sans clé, les tickets fonctionnent quand même, mais sans
  // l'entretien IA — la personne décrit son problème et le staff le reçoit.
  const geminiApiKey = process.env.GEMINI_API_KEY || null;
  const gemini = geminiApiKey ? new GeminiClient(geminiApiKey, geminiModel) : null;
  const aiEnabled = Boolean(gemini);
  if (!aiEnabled) console.log("[tickets] GEMINI_API_KEY absente — tickets sans entretien IA.");

  // Fils de ticket en cours (choix IA/sans IA, puis entretien) — non
  // persisté : un entretien perdu au redémarrage est un cas limite acceptable,
  // contrairement aux tickets ouverts ci-dessous qui, eux, doivent survivre.
  /** @type {Map<string, {userId: string, username: string, started: boolean, history: {role: "user"|"model", text: string}[]}>} */
  const intakeByThread = new Map();

  const ticketsState = loadJSON(STATE_FILE, { panelMessageId: null, userRoleId: null, categoryId: null });
  function persistTicketsState() {
    saveJSON(STATE_FILE, ticketsState);
  }

  /** @type {{channelId: string, userId: string, username: string, summary: string, severity: number|null, viaAi: boolean, createdAt: number}[]} */
  let openTickets = loadJSON(OPEN_FILE, []);
  function persistOpenTickets() {
    saveJSON(OPEN_FILE, openTickets);
  }
  function removeOpenTicket(channelId) {
    openTickets = openTickets.filter((t) => t.channelId !== channelId);
    persistOpenTickets();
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
    return openTickets.some((t) => t.userId === userId);
  }

  function isStaff(interaction) {
    return Boolean(interaction.member?.roles.cache.has(staffRoleId));
  }

  // Lève le délai d'une personne ; renvoie le message à afficher au staff.
  function liftCooldown(userId) {
    const had = cooldownByUser.delete(userId);
    if (had) persistCooldown();
    return had
      ? `⏱️ Délai levé pour <@${userId}> : un nouveau ticket est possible tout de suite.`
      : `ℹ️ <@${userId}> n'avait aucun délai en cours — il peut déjà prendre un ticket.`;
  }

  const client = modBot.client;

  async function ensurePanelPosted(channel) {
    if (ticketsState.panelMessageId) {
      const existing = await channel.messages.fetch(ticketsState.panelMessageId).catch(() => null);
      if (existing) {
        // Met à jour le texte du panneau existant (le système a changé).
        await existing.edit(buildPanelMessage(aiEnabled)).catch(() => {});
        return;
      }
    }
    const sent = await channel.send(buildPanelMessage(aiEnabled)).catch((err) => {
      console.error("[tickets] Impossible de poster le panneau automatiquement :", err);
      return null;
    });
    if (sent) {
      ticketsState.panelMessageId = sent.id;
      persistTicketsState();
    }
  }

  // Rôle "Ticket user" : donné à la personne tant que son ticket est ouvert,
  // retiré à la fermeture. Fourni par TICKETS_USER_ROLE_ID, sinon retrouvé
  // (ID mémorisé, puis par nom) ou créé automatiquement.
  async function ensureUserRole(guild) {
    const knownId = configuredUserRoleId || ticketsState.userRoleId;
    if (knownId) {
      const role = guild.roles.cache.get(knownId) ?? (await guild.roles.fetch(knownId).catch(() => null));
      if (role) return role;
    }
    let role = guild.roles.cache.find((r) => r.name === USER_ROLE_NAME);
    if (!role) {
      role = await guild.roles
        .create({ name: USER_ROLE_NAME, mentionable: false, reason: "Rôle des membres ayant un ticket ouvert" })
        .catch((err) => {
          console.error("[tickets] Échec création du rôle Ticket user :", err);
          return null;
        });
    }
    if (role) {
      ticketsState.userRoleId = role.id;
      persistTicketsState();
    }
    return role;
  }

  // Catégorie qui contient les salons de tickets : fournie par
  // TICKETS_CATEGORY_ID, sinon retrouvée/créée (invisible pour @everyone).
  async function ensureCategory(guild) {
    const knownId = configuredCategoryId || ticketsState.categoryId;
    if (knownId) {
      const cat = guild.channels.cache.get(knownId) ?? (await guild.channels.fetch(knownId).catch(() => null));
      if (cat) return cat;
    }
    let category = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === CATEGORY_NAME);
    if (!category) {
      category = await guild.channels
        .create({
          name: CATEGORY_NAME,
          type: ChannelType.GuildCategory,
          permissionOverwrites: [
            { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
            { id: staffRoleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
          ],
        })
        .catch((err) => {
          console.error("[tickets] Échec création de la catégorie tickets :", err);
          return null;
        });
    }
    if (category) {
      ticketsState.categoryId = category.id;
      persistTicketsState();
    }
    return category;
  }

  async function resolveStaffChannel() {
    if (!staffChannelId) return null;
    return (
      client.channels.cache.get(staffChannelId) ??
      (await client.channels.fetch(staffChannelId).catch((err) => {
        console.error(`[tickets] Salon TICKETS_STAFF_CHANNEL_ID (${staffChannelId}) inaccessible : ${err.message}`);
        return null;
      }))
    );
  }

  // Vide entièrement le salon staff : suppression groupée pour les messages
  // de moins de 14 jours (limite Discord), un par un pour les plus anciens.
  async function wipeStaffChannel(channel) {
    let deleted = 0;
    for (let round = 0; round < 500; round++) {
      const batch = await channel.messages.fetch({ limit: 100 }).catch((err) => {
        console.error("[tickets] Lecture du salon staff impossible :", err.message);
        return null;
      });
      if (!batch || batch.size === 0) break;

      let roundDeleted = 0;
      const bulk = await channel.bulkDelete(batch, true).catch(() => null);
      roundDeleted += bulk?.size ?? 0;
      for (const msg of batch.values()) {
        if (bulk?.has(msg.id)) continue;
        await msg
          .delete()
          .then(() => roundDeleted++)
          .catch((err) => console.error(`[tickets] Suppression du message ${msg.id} impossible :`, err.message));
      }
      deleted += roundDeleted;
      if (roundDeleted === 0) break; // plus rien de supprimable, on évite de boucler
    }
    console.log(`[tickets] Salon staff vidé : ${deleted} message(s) supprimé(s).`);
  }

  // Poste (ou retrouve) le panneau de gestion dans le salon staff, comme le
  // panneau de tickets : l'ID du message est mémorisé. Le contenu (liste des
  // tickets ouverts) est réécrit à chaque appel.
  async function ensureStaffPanelPosted() {
    const staffChannel = await resolveStaffChannel();
    if (!staffChannel) return;

    if (ticketsState.staffPanelMessageId) {
      const existing = await staffChannel.messages.fetch(ticketsState.staffPanelMessageId).catch(() => null);
      if (existing) {
        await existing.edit(buildStaffPanelMessage(openTickets)).catch(() => {});
        return;
      }
    }
    const sent = await staffChannel.send(buildStaffPanelMessage(openTickets)).catch((err) => {
      console.error("[tickets] Impossible de poster le panneau staff :", err);
      return null;
    });
    if (sent) {
      ticketsState.staffPanelMessageId = sent.id;
      persistTicketsState();
    }
  }

  // Met à jour la liste des tickets du panneau quand un ticket s'ouvre ou se ferme.
  function refreshStaffPanel() {
    ensureStaffPanelPosted().catch((err) => console.error("[tickets] Échec mise à jour du panneau staff :", err));
  }

  async function notifyStaff(channel, ticket) {
    const staffChannel = await resolveStaffChannel();
    if (!staffChannel) return;

    const embed = new EmbedBuilder()
      .setTitle("🎫 Nouveau ticket")
      .setDescription(ticket.summary.slice(0, 1000))
      .addFields(
        { name: "Membre", value: `<@${ticket.userId}>`, inline: true },
        { name: "Salon", value: `${channel}`, inline: true },
        { name: "Analyse", value: ticket.viaAi ? `IA — gravité ${ticket.severity}/5` : "Sans IA", inline: true }
      );
    // Pas de ping du rôle staff : un ticket n'est pas prioritaire.
    await staffChannel.send({ embeds: [embed] }).catch(() => {});
  }

  // Crée le salon textuel privé du ticket, donne le rôle "Ticket user" et
  // enregistre le ticket comme ouvert. Renvoie le salon, ou null en cas d'échec.
  async function createTicketChannel(guild, { userId, username, summary, severity, viaAi }) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return null;

    const role = await ensureUserRole(guild);
    if (role) {
      await member.roles.add(role).catch((err) => console.error("[tickets] Échec attribution du rôle Ticket user :", err));
    }

    const category = await ensureCategory(guild);
    const access = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];

    const channel = await guild.channels
      .create({
        name: sanitizeChannelName(username),
        type: ChannelType.GuildText,
        parent: category?.id ?? null,
        topic: `Ticket de ${username} — ${viaAi ? `analysé par IA, gravité ${severity}/5` : "sans IA"} — non prioritaire`.slice(0, 1024),
        permissionOverwrites: [
          { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
          { id: userId, allow: access },
          { id: staffRoleId, allow: access },
        ],
      })
      .catch((err) => {
        console.error("[tickets] Échec création du salon de ticket :", err);
        return null;
      });

    if (!channel) {
      if (role) await member.roles.remove(role).catch(() => {});
      return null;
    }

    const ticket = { channelId: channel.id, userId, username, summary, severity: viaAi ? severity : null, viaAi, createdAt: Date.now() };
    openTickets.push(ticket);
    persistOpenTickets();
    refreshStaffPanel();

    const embed = new EmbedBuilder()
      .setTitle("🎫 Ticket ouvert")
      .setDescription(summary.slice(0, 1500))
      .addFields({ name: "Analyse", value: viaAi ? `IA — gravité ${severity}/5` : "Sans IA", inline: true });
    const closeRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(CLOSE_TICKET_ID).setLabel("Terminé").setEmoji("✅").setStyle(ButtonStyle.Success)
    );
    await channel
      .send({
        content: `<@${userId}> ton salon de ticket est prêt. Le staff y a accès.\n\n${NOT_PRIORITY_NOTICE}`,
        embeds: [embed],
        components: [closeRow],
      })
      .catch(() => {});

    await notifyStaff(channel, ticket);
    return channel;
  }

  // Ticket terminé : retire le rôle (sauf si la personne a un autre ticket
  // ouvert), supprime le salon et oublie le ticket.
  async function closeTicket(guild, ticket, channel) {
    removeOpenTicket(ticket.channelId);
    refreshStaffPanel();

    if (!openTickets.some((t) => t.userId === ticket.userId)) {
      const role = await ensureUserRole(guild);
      const member = await guild.members.fetch(ticket.userId).catch(() => null);
      if (role && member) {
        await member.roles.remove(role).catch((err) => console.error("[tickets] Échec retrait du rôle Ticket user :", err));
      }
    }

    const target = channel ?? (await guild.channels.fetch(ticket.channelId).catch(() => null));
    await target?.delete("Ticket terminé").catch((err) => console.error("[tickets] Échec suppression du salon de ticket :", err));
  }

  // Termine un entretien (IA ou sans IA) qui doit aller au staff : crée le
  // salon, prévient dans le fil, archive le fil.
  async function escalateToChannel(guild, thread, intake, { summary, severity, viaAi }) {
    intakeByThread.delete(thread.id);
    const channel = await createTicketChannel(guild, {
      userId: intake.userId,
      username: intake.username,
      summary,
      severity,
      viaAi,
    });

    if (!channel) {
      // Pas de salon créé : on rend la possibilité de réessayer plutôt que
      // de bloquer la personne 1 jour pour une erreur de notre côté.
      cooldownByUser.delete(intake.userId);
      persistCooldown();
      await thread.send("❌ Je n'ai pas réussi à créer ton salon de ticket. Réessaie plus tard ou préviens le staff.").catch(() => {});
      await thread.setArchived(true, "Échec création du salon de ticket").catch(() => {});
      return null;
    }

    await thread.send(`✅ Ton salon de ticket est ouvert : ${channel}\n\n${NOT_PRIORITY_NOTICE}`).catch(() => {});
    await thread.setArchived(true, "Ticket transféré dans un salon dédié").catch(() => {});
    return channel;
  }

  // Réinitialisation complète (une seule fois par RESET_VERSION) : supprime les salons de tickets
  // ouverts et les fils d'entretien actifs, retire le rôle "Ticket user" à tout le monde,
  // vide la liste des tickets ouverts et remet tous les délais à zéro.
  async function resetAllTickets(guild, panelChannel) {
    console.log("[tickets] Réinitialisation complète des tickets…");
    const tickets = [...openTickets];
    openTickets = [];
    persistOpenTickets();
    cooldownByUser.clear();
    persistCooldown();
    intakeByThread.clear();
    refreshStaffPanel();

    let channelsDeleted = 0;
    let threadsDeleted = 0;
    for (const t of tickets) {
      const ch = await guild.channels.fetch(t.channelId).catch(() => null);
      if (!ch) continue;
      await ch
        .delete("Réinitialisation des tickets")
        .then(() => channelsDeleted++)
        .catch((err) => console.error(`[tickets] Suppression du salon ${t.channelId} impossible :`, err.message));
    }

    if (panelChannel?.threads) {
      const active = await panelChannel.threads.fetchActive().catch(() => null);
      for (const thread of active?.threads.values() ?? []) {
        if (!thread.name.startsWith("ticket-")) continue;
        await thread
          .delete("Réinitialisation des tickets")
          .then(() => threadsDeleted++)
          .catch((err) => console.error(`[tickets] Suppression du fil ${thread.id} impossible :`, err.message));
      }
    }

    const role = await ensureUserRole(guild);
    let rolesRemoved = 0;
    if (role) {
      const holders = new Set([...role.members.keys(), ...tickets.map((t) => t.userId)]);
      for (const id of holders) {
        const member = await guild.members.fetch(id).catch(() => null);
        if (member?.roles.cache.has(role.id)) {
          await member.roles
            .remove(role, "Réinitialisation des tickets")
            .then(() => rolesRemoved++)
            .catch((err) => console.error(`[tickets] Retrait du rôle Ticket user impossible pour ${id} :`, err.message));
        }
      }
    }
    console.log(
      `[tickets] Réinitialisation terminée : ${tickets.length} ticket(s) ouvert(s) effacé(s), ` +
        `${channelsDeleted} salon(s) et ${threadsDeleted} fil(s) supprimé(s), rôle retiré à ${rolesRemoved} personne(s), délais remis à zéro.`
    );
  }

  client.once("clientReady", async () => {
    console.log(`[tickets] Connecté en tant que ${client.user.tag}`);

    const panelChannel =
      client.channels.cache.get(panelChannelId) ?? (await client.channels.fetch(panelChannelId).catch(() => null));
    if (panelChannel) {
      await ensurePanelPosted(panelChannel);
      // Donne au staff l'accès à tous les fils de ce salon (y compris
      // privés) sans avoir à être ajouté individuellement à chacun.
      await panelChannel.permissionOverwrites.edit(staffRoleId, { ManageThreads: true }).catch((err) => {
        console.error("[tickets] Échec attribution accès staff aux fils (permission Gérer les rôles manquante ?) :", err.message);
      });
    } else {
      console.error(`[tickets] Salon TICKETS_PANEL_CHANNEL_ID (${panelChannelId}) introuvable.`);
    }

    // Vidage unique du salon staff (une fois par STAFF_WIPE_VERSION), puis
    // nouveau panneau : liste des tickets + sélecteur de membre.
    if (staffChannelId && (ticketsState.staffWipeVersion ?? 0) < STAFF_WIPE_VERSION) {
      const staffChannel = await resolveStaffChannel();
      if (staffChannel?.isTextBased() && typeof staffChannel.bulkDelete === "function") {
        try {
          await wipeStaffChannel(staffChannel);
          ticketsState.staffPanelMessageId = null;
          ticketsState.staffWipeVersion = STAFF_WIPE_VERSION;
          persistTicketsState();
        } catch (err) {
          console.error("[tickets] Erreur pendant le vidage du salon staff :", err);
        }
      }
    }
    await ensureStaffPanelPosted();

    const guild = client.guilds.cache.first();
    if (guild) {
      await ensureUserRole(guild);
      await ensureCategory(guild);
      if ((ticketsState.resetVersion ?? 0) < RESET_VERSION) {
        try {
          await resetAllTickets(guild, panelChannel);
        } catch (err) {
          console.error("[tickets] Erreur pendant la réinitialisation :", err);
        } finally {
          // Marqué fait même en cas d'erreur partielle, pour ne jamais effacer de nouveaux tickets au redémarrage suivant.
          ticketsState.resetVersion = RESET_VERSION;
          persistTicketsState();
        }
      }
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      // --- Ouverture : crée le fil et propose IA / sans IA ---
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
          await interaction.reply({ content: "Tu as déjà un ticket en cours.", ephemeral: true });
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
          username: interaction.user.username,
          started: false,
          history: [],
        });

        await thread
          .send({
            content: aiEnabled
              ? `${interaction.user} comment veux-tu procéder ?\n\n` +
                "🤖 **Passer par l'IA** : elle te pose des questions pour comprendre ta situation (la conversation " +
                "est analysée par une IA) et peut régler certains cas toute seule.\n" +
                "⏭️ **Sans IA** : tu expliques ton problème directement et le staff reçoit ton ticket tel quel.\n\n" +
                NOT_PRIORITY_NOTICE
              : `${interaction.user} clique ci-dessous pour décrire ton problème : le staff recevra ton ticket tel quel.\n\n` +
                NOT_PRIORITY_NOTICE,
            components: [buildModeChoiceRow(aiEnabled)],
          })
          .catch(() => {});

        await interaction.reply({ content: `Ton ticket est ouvert : ${thread}`, ephemeral: true });
        return;
      }

      // --- Choix : passer par l'IA ---
      if (interaction.isButton() && interaction.customId === MODE_AI_ID) {
        const intake = intakeByThread.get(interaction.channelId);
        if (!intake || intake.userId !== interaction.user.id) {
          await interaction.reply({ content: "Ce choix est réservé à la personne qui a ouvert le ticket.", ephemeral: true });
          return;
        }
        if (!aiEnabled) {
          // Vieux message affiché avant que la clé Gemini ne soit retirée.
          await interaction.reply({ content: "L'IA n'est pas disponible — utilise le bouton **Sans IA**.", ephemeral: true });
          return;
        }
        intake.started = true;
        await interaction.update({
          content:
            `${interaction.user} ⚠️ **Cette conversation est analysée par une IA.** Décris ta situation, elle va te ` +
            "poser des questions avant de juger si un admin doit intervenir.\n\n" +
            "Même si un admin doit intervenir, **ton ticket ne sera pas prioritaire**.",
          components: [],
        });
        return;
      }

      // --- Choix : sans IA (une fenêtre pour décrire le problème) ---
      if (interaction.isButton() && interaction.customId === MODE_NOAI_ID) {
        const intake = intakeByThread.get(interaction.channelId);
        if (!intake || intake.userId !== interaction.user.id) {
          await interaction.reply({ content: "Ce choix est réservé à la personne qui a ouvert le ticket.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(NOAI_MODAL_ID)
          .setTitle(aiEnabled ? "Ticket sans IA" : "Ton ticket")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(NOAI_INPUT_ID)
                .setLabel("Décris ton problème (non prioritaire)")
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1500)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === NOAI_MODAL_ID) {
        const intake = intakeByThread.get(interaction.channelId);
        if (!intake || intake.userId !== interaction.user.id) {
          await interaction.reply({ content: "Ce ticket n'est plus en attente.", ephemeral: true });
          return;
        }
        const text = interaction.fields.getTextInputValue(NOAI_INPUT_ID).trim();
        await interaction.deferReply({ ephemeral: true });

        const channel = await escalateToChannel(interaction.guild, interaction.channel, intake, {
          summary: text || "(pas de description)",
          severity: null,
          viaAi: false,
        });
        await interaction.editReply(
          channel
            ? `✅ Ton salon de ticket est ouvert : ${channel}\nRappel : ce ticket n'est pas prioritaire.`
            : "❌ Impossible de créer ton salon, réessaie plus tard."
        );
        return;
      }

      // --- Panneau staff : lever le délai de n'importe quel membre du serveur ---
      if (interaction.isUserSelectMenu() && interaction.customId === STAFF_CD_USER_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const userId = interaction.values[0];
        const text = liftCooldown(userId);

        // On réécrit le panneau pour remettre le menu à zéro (sinon le membre
        // choisi reste affiché et on ne peut pas le re-sélectionner).
        await interaction.update(buildStaffPanelMessage(openTickets));
        await interaction.followUp({ content: text, ephemeral: true });
        return;
      }

      // --- Panneau staff : recherche d'un membre par pseudo ou ID ---
      if (interaction.isButton() && interaction.customId === STAFF_CD_SEARCH_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(STAFF_CD_MODAL_ID)
          .setTitle("Lever le délai d'un membre")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(STAFF_CD_INPUT_ID)
                .setLabel("Pseudo, mention ou ID du membre")
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === STAFF_CD_MODAL_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const query = interaction.fields.getTextInputValue(STAFF_CD_INPUT_ID).trim();
        const idMatch = query.match(/^<@!?(\d{15,25})>$/) ?? query.match(/^(\d{15,25})$/);
        if (idMatch) {
          // Par ID : marche même si la personne a quitté le serveur.
          await interaction.reply({ content: liftCooldown(idMatch[1]), ephemeral: true });
          return;
        }

        await interaction.deferReply({ ephemeral: true });
        const results = await interaction.guild.members
          .search({ query: query.replace(/^@/, ""), limit: 25 })
          .catch((err) => {
            console.error("[tickets] Recherche de membre impossible :", err.message);
            return null;
          });
        const found = results ? [...results.values()].filter((m) => !m.user.bot) : [];
        if (found.length === 0) {
          await interaction.editReply("Aucun membre trouvé pour cette recherche. Essaie un autre pseudo ou l'ID.");
          return;
        }
        if (found.length === 1) {
          await interaction.editReply(liftCooldown(found[0].id));
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId(STAFF_CD_PICK_ID)
          .setPlaceholder("Plusieurs membres trouvés — choisis")
          .addOptions(
            found.slice(0, 25).map((m) => ({
              label: (m.displayName ?? m.user.username).slice(0, 100),
              description: `@${m.user.username}`.slice(0, 100),
              value: m.id,
            }))
          );
        await interaction.editReply({
          content: `${found.length} membres correspondent :`,
          components: [new ActionRowBuilder().addComponents(select)],
        });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === STAFF_CD_PICK_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        await interaction.update({ content: liftCooldown(interaction.values[0]), components: [] });
        return;
      }

      // --- Panneau staff : liste des tickets ouverts ---
      if (interaction.isButton() && interaction.customId === STAFF_MANAGE_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        if (openTickets.length === 0) {
          await interaction.reply({ content: "Aucun ticket ouvert.", ephemeral: true });
          return;
        }
        const shown = openTickets.slice(0, 25);
        const select = new StringSelectMenuBuilder()
          .setCustomId(STAFF_PICK_ID)
          .setPlaceholder("Choisis un ticket")
          .addOptions(
            shown.map((t) => ({
              label: `${t.username}${t.severity ? ` — gravité ${t.severity}/5` : ""}`.slice(0, 100),
              description: (t.summary || "(pas de résumé)").replace(/\s+/g, " ").slice(0, 100),
              value: t.channelId,
            }))
          );
        await interaction.reply({
          content: openTickets.length > shown.length ? `${openTickets.length} tickets ouverts, les 25 plus anciens sont affichés.` : undefined,
          components: [new ActionRowBuilder().addComponents(select)],
          ephemeral: true,
        });
        return;
      }

      // --- Panneau staff : ticket choisi, propose les actions ---
      if (interaction.isStringSelectMenu() && interaction.customId === STAFF_PICK_ID) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const ticket = openTickets.find((t) => t.channelId === interaction.values[0]);
        if (!ticket) {
          await interaction.update({ content: "Ce ticket n'est plus ouvert.", components: [] });
          return;
        }
        const suffix = `${ticket.channelId}:${ticket.userId}`;
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`${STAFF_CLOSE_PREFIX}${suffix}`).setLabel("Fermer").setEmoji("✅").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`${STAFF_COOLDOWN_PREFIX}${suffix}`).setLabel("Lever le délai").setEmoji("⏱️").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${STAFF_BOTH_PREFIX}${suffix}`).setLabel("Les deux").setStyle(ButtonStyle.Danger)
        );
        await interaction.update({
          content: `Ticket de <@${ticket.userId}> (${ticket.channelId ? `<#${ticket.channelId}>` : ""}) — que faire ?`,
          components: [row],
        });
        return;
      }

      // --- Panneau staff : exécution de l'action choisie ---
      if (
        interaction.isButton() &&
        (interaction.customId.startsWith(STAFF_CLOSE_PREFIX) ||
          interaction.customId.startsWith(STAFF_COOLDOWN_PREFIX) ||
          interaction.customId.startsWith(STAFF_BOTH_PREFIX))
      ) {
        if (!isStaff(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const id = interaction.customId;
        const action = id.startsWith(STAFF_CLOSE_PREFIX) ? "close" : id.startsWith(STAFF_COOLDOWN_PREFIX) ? "cooldown" : "both";
        const [channelId, userId] = id.slice(id.indexOf(":") + 1).split(":");

        await interaction.deferUpdate();
        const lines = [];

        // Délai levé en premier : le délai démarre à l'ouverture du fil, donc
        // supprimer l'entrée permet de rouvrir un ticket immédiatement (le
        // délai normal repart à ce nouveau ticket).
        if (action !== "close") {
          cooldownByUser.delete(userId);
          persistCooldown();
          lines.push(`⏱️ Délai levé pour <@${userId}> : un nouveau ticket est possible tout de suite.`);
        }
        if (action !== "cooldown") {
          const ticket = openTickets.find((t) => t.channelId === channelId);
          if (ticket) {
            await closeTicket(interaction.guild, ticket, null);
            lines.push(`✅ Ticket de <@${userId}> fermé.`);
          } else {
            lines.push("ℹ️ Ce ticket était déjà fermé.");
          }
        }
        await interaction.editReply({ content: lines.join("\n"), components: [] });
        return;
      }

      // --- Bouton "Terminé" dans le salon du ticket ---
      if (interaction.isButton() && interaction.customId === CLOSE_TICKET_ID) {
        const ticket = openTickets.find((t) => t.channelId === interaction.channelId);
        const allowed = isStaff(interaction) || (ticket && ticket.userId === interaction.user.id);
        if (!allowed) {
          await interaction.reply({ content: "Tu ne peux pas fermer ce ticket.", ephemeral: true });
          return;
        }
        await interaction.reply("✅ Ticket terminé, suppression du salon...");
        if (ticket) {
          await closeTicket(interaction.guild, ticket, interaction.channel);
        } else {
          // Salon orphelin (ticket plus connu du bot) : on le supprime quand même.
          await interaction.channel.delete("Ticket terminé").catch(() => {});
        }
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

  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;

    // --- Entretien IA dans un fil de ticket (seulement si l'IA a été choisie) ---
    const intake = intakeByThread.get(message.channelId);
    if (!intake || !intake.started || intake.userId !== message.author.id) return;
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

    if (analysis.isMisuse) {
      intakeByThread.delete(message.channelId);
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
      intakeByThread.delete(message.channelId);
      await message.channel.send("🔒 Ticket résolu, il se ferme automatiquement.").catch(() => {});
      await message.channel.setArchived(true, "Ticket résolu par l'IA").catch(() => {});
      return;
    }

    // Un admin doit intervenir : salon privé + rôle "Ticket user" (pas de
    // file d'attente ni de rendez-vous), et on insiste : pas prioritaire.
    await escalateToChannel(message.guild, message.channel, intake, {
      summary: analysis.summary || "(pas de résumé)",
      severity: analysis.severity,
      viaAi: true,
    });
  });

  // Pas de client.login() ici : c'est index.js qui le fait, une fois que
  // moderation-bot.js et tickets-bot.js ont tous les deux fini d'attacher
  // leurs listeners sur ce client partagé.
}

module.exports = { startTicketsBot };
