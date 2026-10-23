"use strict";

const {
  ChannelType,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  AttachmentBuilder,
} = require("discord.js");
const { GeminiClient } = require("./gemini");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");

const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_HISTORY_LEN = 20;
const CLEAR_COMMAND = "!clear";
const DELETE_COMMAND = "!delete";
const BULK_DELETE_BATCH_SIZE = 100;
const HISTORY_FILE = "chat-history.json";
const STATE_FILE = "chat-state.json";
const THREADS_FILE = "chat-threads.json";
const WELCOME_TITLE = "🤖 Bienvenue dans le salon";
const WELCOME_TEXT =
  `**${WELCOME_TITLE}**\n` +
  "Vous pouvez discuter avec une IA ici — écrivez simplement un message. " +
  "`!clear` réinitialise la conversation, `!delete` efface le salon.\n\n" +
  "⚠️ N'en abusez pas (spam, insultes...) sous peine de bannissement " +
  "définitif — ce salon est surveillé par notre bot de modération.";

const THREAD_PANEL_TITLE = "💬 Discussions privées avec l'IA";
const START_THREAD_BUTTON_ID = "chat_start_thread";
const DELETE_THREAD_BUTTON_ID = "chat_delete_thread";
const RESET_THREAD_BUTTON_ID = "chat_reset_thread";
const SWITCH_THREAD_BUTTON_ID = "chat_switch_thread";
const SAVE_THREAD_BUTTON_ID = "chat_save_thread";
const THREAD_CONTROL_IDS = [DELETE_THREAD_BUTTON_ID, RESET_THREAD_BUTTON_ID, SWITCH_THREAD_BUTTON_ID, SAVE_THREAD_BUTTON_ID];
const THREAD_AUTO_ARCHIVE_MINUTES = 10080; // 7 jours
const THREAD_MESSAGE_FETCH_LIMIT = 200;
const SAVE_MAX_BYTES = 10 * 1024;

// Partage le Client de modération (voir startModerationBot()) au lieu
// d'ouvrir sa propre connexion sous un second token — modBot.client a déjà
// tous les intents nécessaires (dont DirectMessages + les partials DM).
function startChatBot(modBot) {
  if (!modBot?.client) {
    console.log("[chat] Bot de modération indisponible — bot de chat désactivé (même compte Discord, pas de token séparé).");
    return;
  }

  let geminiApiKey, channelId;
  try {
    geminiApiKey = requireEnv("GEMINI_API_KEY");
    channelId = requireEnv("CHANNEL_ID");
  } catch (err) {
    console.error(`[chat] ${err.message} — bot de chat désactivé.`);
    return;
  }
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  // Optionnel, réutilise le rôle staff des tickets plutôt que d'ajouter
  // une énième variable "rôle staff" par bot — sert à donner au staff
  // humain accès à tous les fils privés IA (voir ensureStaffThreadAccess).
  const staffRoleId = process.env.TICKETS_STAFF_ROLE_ID || null;

  const gemini = new GeminiClient(geminiApiKey, geminiModel);

  // Clé "channelId:userId" plutôt que juste channelId : dans le salon
  // partagé, chaque personne a sa propre conversation avec l'IA au lieu
  // que tout le monde alimente le même historique (ce qui mélangeait les
  // messages de plusieurs personnes dans un seul contexte incohérent). En
  // DM le channelId est déjà unique par personne, donc ça ne change rien.
  /** @type {Map<string, {role: "user" | "model", text: string}[]>} */
  const conversationHistory = new Map(Object.entries(loadJSON(HISTORY_FILE, {})));
  const chatState = loadJSON(STATE_FILE, { welcomeMessageId: null, threadPanelMessageId: null });

  // Discussions privées (fils dédiés) : un fil actif par personne à la
  // fois. historyByThread partage son contexte IA entre tout le monde
  // présent dans le fil (contrairement au salon public) — c'est voulu,
  // puisqu'on y entre uniquement par invitation explicite du propriétaire.
  const threadsState = loadJSON(THREADS_FILE, { activeThreadByUser: {}, historyByThread: {} });

  function historyKey(message) {
    return `${message.channelId}:${message.author.id}`;
  }

  function trimHistory(entry) {
    const excess = entry.length - MAX_HISTORY_LEN;
    if (excess > 0) entry.splice(0, excess);
  }

  function persistHistory() {
    saveJSON(HISTORY_FILE, Object.fromEntries(conversationHistory));
  }

  function persistChatState() {
    saveJSON(STATE_FILE, chatState);
  }

  function persistThreadsState() {
    saveJSON(THREADS_FILE, threadsState);
  }

  function clearHistoriesForChannel(channelId) {
    const prefix = `${channelId}:`;
    for (const key of conversationHistory.keys()) {
      if (key.startsWith(prefix)) conversationHistory.delete(key);
    }
  }

  // Ne garde que les lignes les plus récentes qui tiennent dans la limite
  // d'octets — jamais de coupe au milieu d'une ligne/caractère multi-octet.
  function buildTranscriptWithinLimit(lines, maxBytes) {
    const kept = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes = Buffer.byteLength(lines[i] + "\n", "utf8");
      if (bytes + lineBytes > maxBytes) break;
      kept.unshift(lines[i]);
      bytes += lineBytes;
    }
    return kept.join("\n");
  }

  function buildThreadPanel() {
    const embed = new EmbedBuilder()
      .setTitle(THREAD_PANEL_TITLE)
      .setDescription(
        "Envie d'un espace rien qu'à toi pour discuter avec l'IA ? Clique ci-dessous pour " +
          "ouvrir ton propre fil privé — invisible pour les autres, sauf si tu invites " +
          "quelqu'un via **Ajouter des membres** en haut du fil."
      );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(START_THREAD_BUTTON_ID)
        .setLabel("Commencer une discussion privée")
        .setEmoji("💬")
        .setStyle(ButtonStyle.Primary)
    );
    return { embeds: [embed], components: [row] };
  }

  function buildThreadControlRow() {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(DELETE_THREAD_BUTTON_ID).setLabel("Supprimer").setEmoji("🗑️").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(RESET_THREAD_BUTTON_ID).setLabel("Réinitialiser").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(SWITCH_THREAD_BUTTON_ID)
        .setLabel("Changer de conversation")
        .setEmoji("🔁")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(SAVE_THREAD_BUTTON_ID).setLabel("Enregistrer").setEmoji("💾").setStyle(ButtonStyle.Success)
    );
  }

  const client = modBot.client;

  // Poste le message d'accueil et retient son ID plutôt que de rechercher
  // parmi les 20 derniers messages à chaque redémarrage — sur un salon de
  // chat actif, l'accueil peut vite sortir de cette fenêtre et se
  // dupliquer à chaque restart.
  async function sendWelcomeMessage(channel) {
    const sent = await channel.send(WELCOME_TEXT).catch((err) => {
      console.error("[chat] Impossible de poster le message d'accueil :", err);
      return null;
    });
    if (sent) {
      chatState.welcomeMessageId = sent.id;
      persistChatState();
    }
    return sent;
  }

  async function ensureWelcomePosted(channel) {
    if (chatState.welcomeMessageId) {
      const existing = await channel.messages.fetch(chatState.welcomeMessageId).catch(() => null);
      if (existing) return;
    }
    await sendWelcomeMessage(channel);
  }

  async function ensureThreadPanelPosted(channel) {
    if (chatState.threadPanelMessageId) {
      const existing = await channel.messages.fetch(chatState.threadPanelMessageId).catch(() => null);
      if (existing) return;
    }
    const sent = await channel.send(buildThreadPanel()).catch((err) => {
      console.error("[chat] Impossible de poster le panneau de discussions privées :", err);
      return null;
    });
    if (sent) {
      chatState.threadPanelMessageId = sent.id;
      persistChatState();
    }
  }

  // Un fil privé n'est visible que de son créateur, des personnes
  // invitées, et de quiconque a la permission Manage Threads sur le salon
  // PARENT (règle native Discord) — donne donc cette permission au rôle
  // staff sur le salon du chat, pour que le staff humain voie tous les
  // fils IA (y compris privés) sans avoir à être ajouté individuellement à
  // chacun. Sans TICKETS_STAFF_ROLE_ID configuré, ne fait rien.
  async function ensureStaffThreadAccess(channel) {
    if (!staffRoleId) return;
    await channel.permissionOverwrites
      .edit(staffRoleId, { ViewChannel: true, ManageThreads: true, ReadMessageHistory: true })
      .catch((err) => {
        console.error(
          "[chat] Échec d'attribution de l'accès staff aux fils privés (permission Gérer les rôles manquante ?) :",
          err.message
        );
      });
  }

  // Crée un fil privé pour `user` dans `panelChannel`, l'enregistre comme
  // fil actif de cette personne, et poste le message d'accueil avec les
  // boutons de contrôle.
  async function createPrivateThread(panelChannel, user) {
    const thread = await panelChannel.threads.create({
      name: `chat-${user.username}`.slice(0, 90),
      type: ChannelType.PrivateThread,
      invitable: true,
      autoArchiveDuration: THREAD_AUTO_ARCHIVE_MINUTES,
      reason: `Discussion privée demandée par ${user.tag ?? user.username}`,
    });

    await thread.members.add(user.id).catch(() => {});

    threadsState.activeThreadByUser[user.id] = thread.id;
    threadsState.historyByThread[thread.id] = [];
    persistThreadsState();

    const embed = new EmbedBuilder()
      .setTitle("🎬 Ta discussion privée démarre")
      .setDescription(
        `${user}, bienvenue dans ton espace — seul toi peut le voir, sauf si tu invites ` +
          "quelqu'un via **Ajouter des membres** en haut du fil. Écris directement ici pour discuter.\n\n" +
          "🗑️ **Supprimer** efface tout définitivement.\n" +
          "🔄 **Réinitialiser** efface la mémoire de l'IA sans toucher aux messages.\n" +
          "🔁 **Changer de conversation** archive ce fil et t'en ouvre un nouveau.\n" +
          `💾 **Enregistrer** épingle un export texte de la discussion (${SAVE_MAX_BYTES / 1024} Ko max).`
      );

    await thread.send({ content: `${user}`, embeds: [embed], components: [buildThreadControlRow()] }).catch((err) => {
      console.error("[chat] Échec envoi du message d'accueil du fil :", err);
    });

    return thread;
  }

  client.once("clientReady", async () => {
    console.log(`[chat] Connecté en tant que ${client.user.tag}`);

    const channel =
      client.channels.cache.get(channelId) ?? (await client.channels.fetch(channelId).catch(() => null));
    if (channel) {
      await ensureWelcomePosted(channel);
      await ensureThreadPanelPosted(channel);
      await ensureStaffThreadAccess(channel);
    } else {
      console.error(`[chat] Salon CHANNEL_ID (${channelId}) introuvable.`);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isButton()) return;

    try {
      if (interaction.customId === START_THREAD_BUTTON_ID) {
        const existingThreadId = threadsState.activeThreadByUser[interaction.user.id];
        if (existingThreadId) {
          const existingThread = await interaction.guild.channels.fetch(existingThreadId).catch(() => null);
          if (existingThread && !existingThread.archived) {
            await interaction.reply({ content: `Tu as déjà une discussion active : ${existingThread}`, ephemeral: true });
            return;
          }
        }

        await interaction.deferReply({ ephemeral: true });
        const thread = await createPrivateThread(interaction.channel, interaction.user).catch((err) => {
          console.error("[chat] Échec création du fil privé :", err);
          return null;
        });
        await interaction.editReply(thread ? `Ton fil est prêt : ${thread}` : "Une erreur est survenue, réessaie.");
        return;
      }

      if (THREAD_CONTROL_IDS.includes(interaction.customId)) {
        const ownerId = Object.keys(threadsState.activeThreadByUser).find(
          (uid) => threadsState.activeThreadByUser[uid] === interaction.channelId
        );
        if (!ownerId || ownerId !== interaction.user.id) {
          await interaction.reply({
            content: "Seule la personne qui a ouvert cette discussion peut utiliser ce bouton.",
            ephemeral: true,
          });
          return;
        }

        const thread = interaction.channel;

        if (interaction.customId === DELETE_THREAD_BUTTON_ID) {
          await interaction.reply("🗑️ Suppression...");
          delete threadsState.activeThreadByUser[ownerId];
          delete threadsState.historyByThread[thread.id];
          persistThreadsState();
          await thread.delete().catch((err) => console.error("[chat] Échec suppression du fil :", err));
          return;
        }

        if (interaction.customId === RESET_THREAD_BUTTON_ID) {
          threadsState.historyByThread[thread.id] = [];
          persistThreadsState();
          await interaction.reply({
            content: "🔄 Mémoire de l'IA réinitialisée — les messages restent visibles, mais l'IA ne s'en souvient plus.",
            ephemeral: true,
          });
          return;
        }

        if (interaction.customId === SWITCH_THREAD_BUTTON_ID) {
          await interaction.deferReply({ ephemeral: true });
          const panelChannel = thread.parent;
          delete threadsState.activeThreadByUser[ownerId];
          delete threadsState.historyByThread[thread.id];
          persistThreadsState();
          await thread.setArchived(true, "Changement de conversation").catch(() => {});

          const newThread = panelChannel
            ? await createPrivateThread(panelChannel, interaction.user).catch((err) => {
                console.error("[chat] Échec création du nouveau fil :", err);
                return null;
              })
            : null;
          await interaction.editReply(newThread ? `🔁 Nouvelle discussion : ${newThread}` : "Une erreur est survenue, réessaie.");
          return;
        }

        if (interaction.customId === SAVE_THREAD_BUTTON_ID) {
          await interaction.deferReply({ ephemeral: true });

          const messages = await thread.messages.fetch({ limit: THREAD_MESSAGE_FETCH_LIMIT }).catch(() => null);
          const ordered = messages ? [...messages.values()].reverse() : [];
          const lines = ordered
            .filter((m) => m.content.trim())
            .map((m) => `${m.author.bot ? "IA" : m.author.username}: ${m.content}`);

          if (lines.length === 0) {
            await interaction.editReply("Rien à enregistrer, la discussion est vide.");
            return;
          }

          const text = buildTranscriptWithinLimit(lines, SAVE_MAX_BYTES);
          const attachment = new AttachmentBuilder(Buffer.from(text, "utf8"), { name: `conversation-${thread.id}.txt` });
          const sent = await thread
            .send({ content: "💾 Export de la conversation :", files: [attachment] })
            .catch((err) => {
              console.error("[chat] Échec envoi de l'export :", err);
              return null;
            });
          if (sent) await sent.pin().catch(() => {});

          await interaction.editReply(sent ? "💾 Conversation enregistrée et épinglée dans le fil." : "Échec de l'enregistrement.");
          return;
        }
      }
    } catch (err) {
      console.error("[chat] Erreur interaction :", err);
    }
  });

  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;
    if (!message.content.trim()) return;

    // --- Discussion privée (fil dédié) : contexte partagé entre tout le
    // monde présent dans le fil, puisqu'on y entre par invitation explicite.
    if (Object.prototype.hasOwnProperty.call(threadsState.historyByThread, message.channelId)) {
      await message.channel.sendTyping().catch(() => {});

      const entry = threadsState.historyByThread[message.channelId];
      entry.push({ role: "user", text: message.content });
      trimHistory(entry);

      let reply;
      try {
        reply = await gemini.ask(entry);
        entry.push({ role: "model", text: reply });
        trimHistory(entry);
      } catch (err) {
        console.error("[chat] Erreur Gemini (fil privé) :", err);
        reply = "Désolé, je n'ai pas pu obtenir de réponse de l'IA pour le moment.";
      }

      if (reply.length > DISCORD_MESSAGE_LIMIT) reply = reply.slice(0, DISCORD_MESSAGE_LIMIT - 3) + "...";

      persistThreadsState();
      await message.channel.send(reply).catch((err) => {
        console.error("[chat] Échec de l'envoi du message (fil privé) :", err);
      });
      return;
    }

    const isDM = message.channel.type === ChannelType.DM;
    if (!isDM && message.channelId !== channelId) return;

    if (message.content.trim().toLowerCase() === CLEAR_COMMAND) {
      conversationHistory.delete(historyKey(message));
      persistHistory();
      await message.channel
        .send("🧹 Historique de conversation réinitialisé.")
        .catch(() => {});
      return;
    }

    if (message.content.trim().toLowerCase() === DELETE_COMMAND) {
      if (isDM) {
        await message.channel
          .send("`!delete` ne fonctionne que dans le salon du serveur, pas en DM.")
          .catch(() => {});
        return;
      }

      if (!message.member?.permissions.has(PermissionFlagsBits.ManageMessages)) {
        await message.channel
          .send("Il te faut la permission Gérer les messages pour faire ça.")
          .catch(() => {});
        return;
      }

      let deletedTotal = 0;
      let stoppedOnOldMessages = false;
      try {
        for (;;) {
          const fetched = await message.channel.messages.fetch({ limit: BULK_DELETE_BATCH_SIZE });
          if (fetched.size === 0) break;

          const deleted = await message.channel.bulkDelete(fetched, true);
          deletedTotal += deleted.size;

          if (deleted.size === 0) {
            stoppedOnOldMessages = fetched.size > 0;
            break;
          }
        }
      } catch (err) {
        console.error("[chat] Erreur lors de la suppression :", err);
      }

      clearHistoriesForChannel(message.channelId);
      persistHistory();

      const note = stoppedOnOldMessages
        ? " (des messages de plus de 14 jours n'ont pas pu être supprimés, limite de Discord)"
        : "";
      await message.channel
        .send(`✅ ${deletedTotal} message(s) supprimé(s)${note}.`)
        .catch(() => {});
      await sendWelcomeMessage(message.channel);
      return;
    }

    await message.channel.sendTyping().catch(() => {});

    const key = historyKey(message);
    const entry = conversationHistory.get(key) ?? [];
    conversationHistory.set(key, entry);
    entry.push({ role: "user", text: message.content });
    trimHistory(entry);

    let reply;
    try {
      reply = await gemini.ask(entry);
      entry.push({ role: "model", text: reply });
      trimHistory(entry);
    } catch (err) {
      console.error("[chat] Erreur Gemini :", err);
      reply = "Désolé, je n'ai pas pu obtenir de réponse de l'IA pour le moment.";
    }

    if (reply.length > DISCORD_MESSAGE_LIMIT) {
      reply = reply.slice(0, DISCORD_MESSAGE_LIMIT - 3) + "...";
    }

    persistHistory();

    await message.channel.send(reply).catch((err) => {
      console.error("[chat] Échec de l'envoi du message :", err);
    });
  });

  // Pas de client.login() ici : moderation-bot.js s'en charge, une fois
  // que tous les modules partageant ce client ont fini de s'y attacher.
}

module.exports = { startChatBot };
