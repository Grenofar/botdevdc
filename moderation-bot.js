"use strict";

const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ApplicationCommandOptionType,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  StringSelectMenuBuilder,
  Routes,
  PermissionsBitField,
} = require("discord.js");
const { GeminiClient } = require("./gemini");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");

const BAN_THRESHOLD = 3;
const STRIKES_FILE = "moderation-strikes.json";
const STATE_FILE = "moderation-state.json";
const QUARANTINE_CHANNEL_NAME = "quarantaine";
const PANEL_TITLE = "🛡️ Panneau modération";
const PANEL_BAN_ID = "mod_panel_ban";
const PANEL_BAN_SELECT_ID = "mod_panel_ban_select";
const PANEL_BAN_LIST_ID = "mod_panel_ban_list";
const PANEL_UNBAN_ID = "mod_panel_unban";
const PANEL_UNBAN_MODAL_ID = "mod_panel_unban_modal";
const PANEL_UNBAN_INPUT_ID = "mod_panel_unban_input";
const PANEL_LIFT_QUARANTINE_ID = "mod_panel_lift_quarantine";
// Gestion des avertissements (voir / ajouter / retirer) : partagée entre le
// panneau modération et le panneau staff des tickets (qui réutilise
// WARN_OPEN_ID tel quel — le handler vit ici, sur le client commun).
const WARN_OPEN_ID = "mod_warn_open";
const WARN_USER_ID = "mod_warn_user";
const WARN_SEARCH_ID = "mod_warn_search";
const WARN_SEARCH_MODAL_ID = "mod_warn_search_modal";
const WARN_SEARCH_INPUT_ID = "mod_warn_search_input";
const WARN_PICK_ID = "mod_warn_pick";
const WARN_BACK_ID = "mod_warn_back";
const WARN_ADD_PREFIX = "mod_warn_add:";
const WARN_ADD_MODAL_PREFIX = "mod_warn_addm:";
const WARN_REASON_INPUT_ID = "mod_warn_reason";
const WARN_REMOVE_PREFIX = "mod_warn_rem:";
const WARN_RESET_PREFIX = "mod_warn_reset:";
const WARN_LIST_MAX_LINES = 20;
const TEMP_RENAME_ID = "mod_temp_rename";
const TEMP_RENAME_MODAL_ID = "mod_temp_rename_modal";
const TEMP_RENAME_INPUT_ID = "mod_temp_rename_input";
const TEMP_KICK_ID = "mod_temp_kick";
const TEMP_KICK_SELECT_ID = "mod_temp_kick_select";
const TEMP_BAN_ID = "mod_temp_ban";
const TEMP_BAN_SELECT_ID = "mod_temp_ban_select";
const TEMP_STATUS_ID = "mod_temp_status";
const TEMP_STATUS_MODAL_ID = "mod_temp_status_modal";
const TEMP_STATUS_INPUT_ID = "mod_temp_status_input";
const TEMP_LOCK_ID = "mod_temp_lock";

// Détection anti-scam/phishing par règles (pas par Gemini) : instantané,
// gratuit, et fiable pour ce genre de pattern — contrairement au jugement
// flou de la modération de ton, ici c'est un fait vérifiable en dur. Liste
// non exhaustive, à enrichir si de nouveaux patterns de scam apparaissent.
const PHISHING_PATTERNS = [
  /d[il1]sc[o0]rd-?(nitro|gift|airdrop)/i,
  /discrod/i,
  /dlscord/i,
  /discocrd/i,
  /steamcommunlty/i,
  /steamcomunity/i,
  /steancommunity/i,
  /steam-community\./i,
  /free\s?-?nitro.{0,40}(https?:\/\/|discord\.gg)/i,
];

function findScamReason(content) {
  return PHISHING_PATTERNS.some((pattern) => pattern.test(content))
    ? "lien de phishing/scam détecté (imitation Discord/Steam, faux Nitro...)"
    : null;
}

// --- Détection de fichiers dangereux (token grabbers, malwares) ---------
// Seule l'extension FINALE compte : Windows exécute selon elle
// ("photo.png.exe" est un exécutable, "invoice.exe.png" non). .js/.py/.sh/
// .ps1 ne sont volontairement pas dans la liste : sur un serveur de
// développeurs, ce sont des fichiers légitimes courants.
const DANGEROUS_EXTENSIONS = new Set([
  "exe", "scr", "bat", "cmd", "pif", "msi", "jar", "vbs", "vbe", "wsf", "wsh",
  "lnk", "hta", "dll", "cpl", "reg", "msc", "gadget", "appx", "msix",
]);
// Extensions de texte/code : on n'y cherche pas de PE caché (le texte "This
// program cannot be run in DOS mode" peut y apparaître légitimement, ex.
// une erreur collée).
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "log", "json", "js", "ts", "py", "java", "c", "cpp", "h", "cs", "go",
  "rs", "html", "css", "csv", "xml", "yml", "yaml", "sh", "sql", "ini", "cfg", "toml",
  "php", "rb", "ps1",
]);
// Au-delà, on ne télécharge pas le fichier (RAM limitée : 256 Mo) — seule
// l'extension est alors vérifiée.
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const DOS_STUB_MARKER = Buffer.from("This program cannot be run in DOS mode");

function lastExtension(name) {
  const parts = String(name ?? "").toLowerCase().split(".");
  return parts.length > 1 ? parts[parts.length - 1] : "";
}

// Exécutable Windows valide : en-tête "MZ" + pointeur vers une signature "PE\0\0".
function isWindowsExecutable(buf) {
  if (buf.length < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) return false;
  const peOffset = buf.readUInt32LE(0x3c);
  return peOffset + 4 <= buf.length && buf.toString("latin1", peOffset, peOffset + 4) === "PE\0\0";
}

function isZip(buf) {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

// Noms de fichiers listés dans le répertoire central d'une archive ZIP (lisible
// même si l'archive est protégée par mot de passe).
function zipEntryNames(buf) {
  const names = [];
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let i = buf.indexOf(signature);
  while (i !== -1 && i + 46 <= buf.length && names.length < 5000) {
    const nameLen = buf.readUInt16LE(i + 28);
    const extraLen = buf.readUInt16LE(i + 30);
    const commentLen = buf.readUInt16LE(i + 32);
    if (i + 46 + nameLen > buf.length) break;
    names.push(buf.toString("utf8", i + 46, i + 46 + nameLen));
    i = buf.indexOf(signature, i + 46 + nameLen + extraLen + commentLen);
  }
  return names;
}

async function downloadAttachment(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

// Renvoie un motif si une pièce jointe est dangereuse, sinon null. Le motif
// ne contient jamais le nom du fichier (il est renvoyé dans le salon : un nom
// piégé pourrait y glisser une mention).
async function findDangerousAttachment(message) {
  for (const attachment of message.attachments.values()) {
    const ext = lastExtension(attachment.name);
    if (DANGEROUS_EXTENSIONS.has(ext)) {
      return "fichier exécutable interdit (possible malware / token grabber)";
    }
    if (!attachment.size || attachment.size > MAX_SCAN_BYTES) continue;

    const buf = await downloadAttachment(attachment.url);
    if (!buf) continue;

    if (isWindowsExecutable(buf)) {
      return "exécutable déguisé en autre type de fichier (possible malware / token grabber)";
    }
    if (!TEXT_EXTENSIONS.has(ext) && buf.includes(DOS_STUB_MARKER)) {
      return "exécutable caché dans un fichier (possible malware / token grabber)";
    }
    if (isZip(buf) && zipEntryNames(buf).some((n) => DANGEROUS_EXTENSIONS.has(lastExtension(n)))) {
      return "archive contenant un exécutable (possible malware / token grabber)";
    }
  }
  return null;
}

function startModerationBot() {
  let discordToken;
  try {
    discordToken = requireEnv("MOD_DISCORD_TOKEN");
  } catch (err) {
    console.error(`[modération] ${err.message} — bot de modération désactivé.`);
    return null;
  }

  // Optionnelle (contrairement aux autres bots IA) : sans elle, le bot
  // démarre quand même mais la modération de ton (insultes/harcèlement,
  // 100% IA, aucun équivalent par règles) reste inactive — seul l'anti-
  // scam/phishing par règles ci-dessus continue de tourner.
  const geminiApiKey = process.env.GEMINI_API_KEY || null;
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const gemini = geminiApiKey ? new GeminiClient(geminiApiKey, geminiModel) : null;
  if (!gemini) {
    console.warn(
      "[modération] GEMINI_API_KEY absente — modération de ton (IA) désactivée, anti-scam/phishing par règles toujours actif."
    );
  }

  // Optionnels : si absents, le scam/phishing retombe sur un ban direct
  // (comportement précédent) plutôt que de désactiver tout le bot pour une
  // variable manquante qui ne concerne qu'une seule fonctionnalité.
  const quarantineRoleId = process.env.MOD_QUARANTINE_ROLE_ID || null;
  const memberRoleId = process.env.WELCOME_VERIFIED_ROLE_ID || null;
  const quarantineStaffRoleId = process.env.TICKETS_STAFF_ROLE_ID || null;
  let quarantineChannel = null;

  // Optionnel — salon vocal "hub" : le rejoindre crée un salon vocal
  // personnel dans la même catégorie et y déplace la personne. Absent =
  // fonctionnalité inactive, pas d'impact sur le reste du bot.
  const voiceHubChannelId = process.env.MOD_VOICE_HUB_CHANNEL_ID || null;
  // channelId -> userId, en mémoire seulement : ces salons sont éphémères,
  // pas besoin de survivre à un redémarrage (un redémarrage pile pendant
  // qu'un salon temporaire existe est un cas limite acceptable).
  const tempVoiceOwners = new Map();
  // channelId -> IDs (rôles ou @everyone) dont Fermer/Ouvrir bascule Connect :
  // @everyone pour un salon public, Dev + Entreprise pour un salon pro.
  const tempVoiceAccess = new Map();

  // Optionnel — salon où poster le panneau de boutons (liste des bannis /
  // débannir / lever quarantaine), en plus des commandes slash qui restent
  // disponibles partout. Absent = pas de panneau posté, rien d'autre
  // désactivé pour autant.
  const panelChannelId = process.env.MOD_PANEL_CHANNEL_ID || null;

  /** @type {Map<string, number>} nombre d'avertissements par utilisateur */
  const strikesByUser = new Map(Object.entries(loadJSON(STRIKES_FILE, {})));

  function persistStrikes() {
    saveJSON(STRIKES_FILE, Object.fromEntries(strikesByUser));
  }

  // Retient l'ID du message panneau plutôt que de le rechercher parmi les
  // derniers messages à chaque redémarrage (même pattern que les autres
  // bots du projet).
  const modState = loadJSON(STATE_FILE, { panelMessageId: null });
  function persistModState() {
    saveJSON(STATE_FILE, modState);
  }

  // Ce Client est aussi partagé par tickets-bot.js et antiraid-bot.js (voir
  // startTicketsBot/startAntiRaidBot) — les intents couvrent donc l'union
  // de ce que les trois utilisent, pas seulement la modération. GuildMembers
  // et GuildPresences sont des intents privilégiés : à activer dans
  // l'onglet Bot de CETTE application Discord (celle de la modération), en
  // plus de Message Content Intent.
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildPresences,
    ],
    // Le bot est Administrator : sans ça, un texte écrit par un membre (ou par
    // l'IA à sa demande) et renvoyé par le bot pourrait ping @everyone ou un rôle.
    // Un envoi qui doit vraiment ping le précise lui-même (allowedMentions).
    allowedMentions: { parse: ["users"], repliedUser: true },
  });

  // Supprime un salon vocal temporaire dès qu'il est vide. Appelé depuis
  // voiceStateUpdate, dont le cache est déjà à jour au moment de l'événement :
  // channel.members reflète donc l'état APRÈS le départ (pas besoin d'attendre
  // ni de refaire une requête). Aucun délai : un salon quitté par tout le monde
  // disparaît immédiatement.
  function scheduleTempVoiceCleanup(channel) {
    if (channel.members.size > 0) return;
    tempVoiceOwners.delete(channel.id);
    tempVoiceAccess.delete(channel.id);
    channel.delete("Salon vocal temporaire vide").catch((err) => {
      console.error("[modération] Échec suppression salon vocal temporaire :", err);
    });
  }

  // Salon où les personnes en quarantaine peuvent plaider leur cas — créé
  // une fois si besoin, permissions refusées à tout le monde sauf le rôle
  // quarantaine (lecture/écriture) et le rôle staff s'il est configuré.
  async function ensureQuarantineChannel(guild) {
    let channel = guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildText && c.name === QUARANTINE_CHANNEL_NAME
    );
    if (channel) return channel;

    const overwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: quarantineRoleId,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
      },
    ];
    if (quarantineStaffRoleId) {
      overwrites.push({
        id: quarantineStaffRoleId,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
      });
    }

    channel = await guild.channels
      .create({ name: QUARANTINE_CHANNEL_NAME, type: ChannelType.GuildText, permissionOverwrites: overwrites })
      .catch((err) => {
        console.error("[modération] Échec création du salon quarantaine :", err);
        return null;
      });
    return channel;
  }

  async function registerCommand(definition) {
    const target = client.guilds.cache.first()?.commands ?? client.application.commands;
    await target.create(definition).catch((err) => {
      console.error(`[modération] Échec enregistrement de la commande "${definition.name}" :`, err);
    });
  }

  function hasPerm(interaction, perm) {
    return Boolean(interaction.memberPermissions?.has(perm));
  }

  // --- Avertissements : lecture/modification du compteur ---
  function getStrikes(userId) {
    return strikesByUser.get(userId) ?? 0;
  }

  function listStrikes() {
    return [...strikesByUser.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  }

  function setStrikes(userId, count) {
    if (count <= 0) strikesByUser.delete(userId);
    else strikesByUser.set(userId, count);
    persistStrikes();
  }

  // Staff autorisé : permission Bannir des membres, ou rôle staff des tickets
  // (même rôle que celui qui gère le panneau des tickets).
  function canManageWarnings(interaction) {
    return (
      hasPerm(interaction, PermissionFlagsBits.BanMembers) ||
      Boolean(quarantineStaffRoleId && interaction.member?.roles?.cache?.has(quarantineStaffRoleId))
    );
  }

  function buildWarnHome() {
    const all = listStrikes();
    const shown = all.slice(0, WARN_LIST_MAX_LINES);
    let list = shown.length ? shown.map(([id, n]) => `• <@${id}> — **${n}/${BAN_THRESHOLD}**`).join("\n") : "_Aucun membre n'a d'avertissement._";
    if (all.length > shown.length) list += `\n… et ${all.length - shown.length} autre(s).`;
    const embed = new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle("⚠️ Avertissements")
      .setDescription(
        `**Membres avertis (${all.length})**\n${list}\n\n` +
          `Choisis un membre dans le menu (tape son pseudo pour chercher), ou utilise **Chercher un membre** (pseudo ou ID). ` +
          `À ${BAN_THRESHOLD} avertissements, la personne est bannie.`
      );
    return {
      embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(
          new UserSelectMenuBuilder().setCustomId(WARN_USER_ID).setPlaceholder("Choisir un membre…").setMinValues(1).setMaxValues(1)
        ),
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(WARN_SEARCH_ID).setLabel("Chercher un membre").setEmoji("🔎").setStyle(ButtonStyle.Secondary)
        ),
      ],
      content: "",
    };
  }

  function buildWarnMember(userId, note) {
    const count = getStrikes(userId);
    const wouldBan = count + 1 >= BAN_THRESHOLD;
    const embed = new EmbedBuilder()
      .setColor(count > 0 ? 0xfee75c : 0x57f287)
      .setTitle("⚠️ Avertissements")
      .setDescription(`<@${userId}> (\`${userId}\`)\n\nAvertissements : **${count}/${BAN_THRESHOLD}**`);
    return {
      content: note ?? "",
      embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`${WARN_ADD_PREFIX}${userId}`)
            .setLabel(wouldBan ? "Ajouter (= bannissement)" : "Ajouter")
            .setEmoji("➕")
            .setStyle(wouldBan ? ButtonStyle.Danger : ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`${WARN_REMOVE_PREFIX}${userId}`)
            .setLabel("Retirer 1")
            .setEmoji("➖")
            .setStyle(ButtonStyle.Success)
            .setDisabled(count === 0),
          new ButtonBuilder()
            .setCustomId(`${WARN_RESET_PREFIX}${userId}`)
            .setLabel("Remettre à zéro")
            .setEmoji("🧹")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(count === 0),
          new ButtonBuilder().setCustomId(WARN_BACK_ID).setLabel("Retour").setEmoji("⬅️").setStyle(ButtonStyle.Secondary)
        ),
      ],
    };
  }

  // Panneau de boutons pour le salon admin — alternative aux commandes
  // slash, pas un remplacement : `/ban-liste`, `/deban` et
  // `/quarantaine-lever` restent disponibles partout. Le menu "lever
  // quarantaine" ne s'affiche que si MOD_QUARANTINE_ROLE_ID est configuré
  // (sinon il n'y a rien à lever). La visibilité du salon lui-même
  // (admins uniquement) est une permission Discord à poser toi-même, pas
  // quelque chose que ce bot impose.
  function buildModerationPanel() {
    const embed = new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle(PANEL_TITLE)
      .setDescription(
        "Actions rapides pour le staff — réservé aux admins (permission " +
          "requise selon le bouton).\n\n" +
          "🔨 **Bannir** — choisis un membre dans le menu à bannir directement.\n" +
          "📋 **Liste des bannis** — affiche les membres actuellement bannis.\n" +
          "🔓 **Débannir** — ouvre une fenêtre pour entrer l'ID à débannir.\n" +
          "⚠️ **Avertissements** — voir, ajouter ou retirer les avertissements d'un membre.\n" +
          (quarantineRoleId
            ? "🔓 **Lever une quarantaine** — choisis un membre dans le menu ci-dessous.\n\n"
            : "\n") +
          "Les commandes `/ban`, `/ban-liste`, `/deban` et `/quarantaine-lever` restent aussi disponibles."
      );

    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(PANEL_BAN_ID)
        .setLabel("Bannir")
        .setEmoji("🔨")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(PANEL_BAN_LIST_ID)
        .setLabel("Liste des bannis")
        .setEmoji("📋")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(PANEL_UNBAN_ID)
        .setLabel("Débannir")
        .setEmoji("🔓")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(WARN_OPEN_ID).setLabel("Avertissements").setEmoji("⚠️").setStyle(ButtonStyle.Secondary)
    );
    const components = [row1];

    if (quarantineRoleId) {
      components.push(
        new ActionRowBuilder().addComponents(
          new UserSelectMenuBuilder()
            .setCustomId(PANEL_LIFT_QUARANTINE_ID)
            .setPlaceholder("Lever la quarantaine de...")
        )
      );
    }

    return { embeds: [embed], components };
  }

  async function ensurePanelPosted(channel) {
    if (modState.panelMessageId) {
      const existing = await channel.messages.fetch(modState.panelMessageId).catch(() => null);
      if (existing) {
        // Met à jour le panneau existant (nouveaux boutons).
        await existing.edit(buildModerationPanel()).catch(() => {});
        return;
      }
    }
    const sent = await channel.send(buildModerationPanel()).catch((err) => {
      console.error("[modération] Impossible de poster le panneau automatiquement :", err);
      return null;
    });
    if (sent) {
      modState.panelMessageId = sent.id;
      persistModState();
    }
  }

  // --- Logique partagée entre les commandes slash et les boutons/menu du
  // panneau, pour ne jamais avoir deux implémentations qui divergent.

  // Ban manuel décidé par le staff — distinct du système d'avertissements
  // (applyStrike) : pas d'escalade automatique ici, c'est une décision
  // humaine directe, donc pas de compteur à incrémenter.
  async function doBan(interaction, targetUser, reason) {
    await interaction.deferReply({ ephemeral: true });
    const finalReason = reason?.trim() || `Banni par ${interaction.user.tag ?? interaction.user.username}`;

    const banned = await interaction.guild.members.ban(targetUser.id, { reason: finalReason }).catch((err) => {
      console.error("[modération] Échec du ban manuel :", err);
      return null;
    });
    if (!banned) {
      await interaction.editReply("Échec du ban — vérifie que la personne n'est pas déjà bannie.");
      return;
    }

    await interaction.editReply(`🔨 ${targetUser.tag ?? targetUser.username} a été banni.\nMotif : ${finalReason}`);
  }

  async function doBanList(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const bans = await interaction.guild.bans.fetch().catch(() => null);
    if (!bans || bans.size === 0) {
      await interaction.editReply("Aucun membre banni actuellement.");
      return;
    }
    const shown = [...bans.values()].slice(0, 25);
    const lines = shown.map(
      (b) => `${b.user.tag ?? b.user.username} (\`${b.user.id}\`)${b.reason ? ` — ${b.reason}` : ""}`
    );
    const extra = bans.size > shown.length ? `\n... et ${bans.size - shown.length} de plus.` : "";
    await interaction.editReply(`**${bans.size} membre(s) banni(s) :**\n${lines.join("\n")}${extra}`);
  }

  async function doDeban(interaction, id) {
    await interaction.deferReply({ ephemeral: true });
    const unbannedUser = await interaction.guild.bans
      .remove(id, `Débanni par ${interaction.user.tag ?? interaction.user.username}`)
      .catch(() => null);
    if (!unbannedUser) {
      await interaction.editReply(
        "Échec — vérifie l'ID (copie-le depuis la liste des bannis), cette personne n'est peut-être pas bannie."
      );
      return;
    }

    // Reset le compteur d'avertissements : sinon la moindre nouvelle
    // infraction re-déclencherait un ban immédiat (seuil déjà atteint).
    strikesByUser.delete(id);
    persistStrikes();

    await interaction.editReply(`✅ ${unbannedUser.tag ?? unbannedUser.username} débanni, compteur d'avertissements réinitialisé.`);
  }

  async function doLiftQuarantine(interaction, targetUser) {
    if (!quarantineRoleId) {
      await interaction.reply({
        content: "Le rôle quarantaine n'est pas configuré (variable MOD_QUARANTINE_ROLE_ID absente).",
        ephemeral: true,
      });
      return;
    }

    const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) {
      await interaction.reply({ content: "Ce membre est introuvable sur le serveur.", ephemeral: true });
      return;
    }

    await member.roles.remove(quarantineRoleId).catch(() => {});
    if (memberRoleId) {
      await member.roles.add(memberRoleId).catch(() => {});
    }
    await member
      .send(`✅ Ta quarantaine sur **${interaction.guild.name}** a été levée par le staff, bienvenue à nouveau !`)
      .catch(() => {});

    await interaction.reply(`✅ Quarantaine levée pour ${targetUser.tag ?? targetUser.username}.`);
  }

  client.once("clientReady", async () => {
    console.log(`[modération] Connecté en tant que ${client.user.tag}`);

    await registerCommand({
      name: "ban",
      description: "Bannit un membre manuellement",
      options: [
        {
          name: "joueur",
          description: "Le membre à bannir",
          type: ApplicationCommandOptionType.User,
          required: true,
        },
        {
          name: "raison",
          description: "Motif du ban (optionnel)",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
      ],
    });
    await registerCommand({
      name: "ban-liste",
      description: "Affiche la liste des membres actuellement bannis",
    });
    await registerCommand({
      name: "deban",
      description: "Débannit un utilisateur par son ID (copie-le depuis /ban-liste)",
      options: [
        {
          name: "id",
          description: "ID Discord de l'utilisateur à débannir",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    });
    await registerCommand({
      name: "quarantaine-lever",
      description: "Lève la quarantaine d'un membre (retire le rôle quarantaine, redonne le rôle Membre)",
      options: [
        {
          name: "joueur",
          description: "Le membre à sortir de quarantaine",
          type: ApplicationCommandOptionType.User,
          required: true,
        },
      ],
    });

    const guild = client.guilds.cache.first();
    if (guild && quarantineRoleId) {
      quarantineChannel = await ensureQuarantineChannel(guild);
    }

    if (panelChannelId) {
      const panelChannel =
        client.channels.cache.get(panelChannelId) ??
        (await client.channels.fetch(panelChannelId).catch(() => null));
      if (panelChannel) {
        await ensurePanelPosted(panelChannel);
      } else {
        console.error(`[modération] Salon MOD_PANEL_CHANNEL_ID (${panelChannelId}) introuvable.`);
      }
    }
  });

  /**
   * Incrémente le compteur d'avertissements d'un utilisateur et applique la
   * conséquence (MP d'avertissement, ou MP + ban au seuil). Partagé avec les
   * autres bots du process (ex. tickets-bot.js pour les abus détectés dans
   * les tickets IA) afin que tout le monde utilise le même compteur — voir
   * `module.exports`.
   * @param {{guildId: string, userId: string, reason: string, example?: string}} args
   * @returns {Promise<{strikes: number, banned: boolean, threshold: number, dmSent: boolean} | null>}
   */
  async function applyStrike({ guildId, userId, reason, example }) {
    const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return null;

    const strikes = (strikesByUser.get(userId) ?? 0) + 1;
    strikesByUser.set(userId, strikes);
    persistStrikes();

    const user = await client.users.fetch(userId).catch(() => null);
    const banned = strikes >= BAN_THRESHOLD;
    let dmSent = false;

    if (banned) {
      // On tente de prévenir en MP avant le ban (après, ce ne sera plus
      // possible : le bot ne partage plus de serveur avec la personne).
      dmSent = Boolean(
        await user
          ?.send(`🔨 Tu as été banni de **${guild.name}** (${strikes}ᵉ infraction).\nMotif : ${reason}`)
          .catch(() => null)
      );

      await guild.members
        .ban(userId, { reason })
        .catch((err) => console.error("[modération] Échec du ban :", err));
    } else {
      const warningText =
        `⚠️ Avertissement ${strikes}/${BAN_THRESHOLD} sur **${guild.name}**.\n` +
        `Motif : ${reason}\n` +
        (example ? `Exemple : *${example}*\n` : "") +
        `Prochaine infraction = bannissement.`;

      dmSent = Boolean(await user?.send(warningText).catch(() => null));
    }

    return { strikes, banned, threshold: BAN_THRESHOLD, dmSent };
  }

  // Un salon créé avec des permissionOverwrites explicites ne "sync" plus
  // automatiquement avec sa catégorie côté API (contrairement à un salon
  // créé à la main dans le client Discord, qui copie les overwrites de la
  // catégorie au moment de la création) — on recopie donc nous-mêmes TOUT
  // ce qui est déjà défini sur la catégorie (pour n'importe quel rôle, pas
  // seulement Membre : ex. "Utiliser l'activation par la voix", sans quoi
  // tout le monde se retrouve en appuyer-pour-parler sur le salon créé
  // alors que la catégorie l'autorisait), puis on fusionne nos propres
  // surcharges par-dessus bit à bit — jamais en écrasant entièrement ce
  // que la catégorie avait déjà pour ce même rôle.
  function categorySyncedOverwrites(category, extraOverwrites) {
    const merged = new Map();
    if (category) {
      for (const [roleId, perm] of category.permissionOverwrites.cache) {
        merged.set(roleId, { allow: new PermissionsBitField(perm.allow.bitfield), deny: new PermissionsBitField(perm.deny.bitfield) });
      }
    }
    for (const extra of extraOverwrites) {
      const existing = merged.get(extra.id) ?? { allow: new PermissionsBitField(), deny: new PermissionsBitField() };
      const extraAllow = new PermissionsBitField(extra.allow ?? []);
      const extraDeny = new PermissionsBitField(extra.deny ?? []);
      merged.set(extra.id, {
        allow: existing.allow.remove(extraDeny).add(extraAllow),
        deny: existing.deny.remove(extraAllow).add(extraDeny),
      });
    }
    return [...merged.entries()].map(([id, perm]) => ({ id, allow: perm.allow, deny: perm.deny }));
  }

  function isTempVoiceOwner(interaction) {
    return tempVoiceOwners.get(interaction.channelId) === interaction.user.id;
  }

  function tempVoiceAccessTargets(channel) {
    return tempVoiceAccess.get(channel.id) ?? [channel.guild.roles.everyone.id];
  }

  // Pas de flag "fermé/ouvert" à maintenir : on relit l'état réel du salon
  // (Connect refusé sur la cible d'accès), comme le reste du projet préfère
  // lire l'état live plutôt que dupliquer un flag en mémoire.
  function isTempVoiceLocked(channel) {
    const overwrite = channel.permissionOverwrites.cache.get(tempVoiceAccessTargets(channel)[0]);
    return !!overwrite?.deny.has(PermissionFlagsBits.Connect);
  }

  // Panneau posté dans le chat du salon vocal temporaire lui-même (les
  // salons vocaux ont leur propre chat texte intégré) — alternative
  // guidée aux permissions natives (que le créateur garde aussi, en plus).
  // `locked` pilote juste le libellé/style du bouton Fermer/Ouvrir ; ce même
  // panneau est réédité en place (voir TEMP_LOCK_ID) plutôt que reposté à
  // chaque clic, sinon le chat du salon sature de messages.
  function buildTempVoicePanel(ownerId, locked) {
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setDescription(`Salon géré par <@${ownerId}> — seul·e cette personne peut utiliser les boutons ci-dessous.`);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(TEMP_RENAME_ID).setLabel("Renommer").setEmoji("✏️").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(TEMP_KICK_ID).setLabel("Kick").setEmoji("👋").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(TEMP_BAN_ID).setLabel("Ban").setEmoji("🔨").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(TEMP_STATUS_ID).setLabel("Statut du salon").setEmoji("💬").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(TEMP_LOCK_ID)
        .setLabel(locked ? "Ouvrir" : "Fermer")
        .setEmoji(locked ? "🔓" : "🔒")
        .setStyle(locked ? ButtonStyle.Success : ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row] };
  }

  // Hub "créer un salon vocal" : rejoindre MOD_VOICE_HUB_CHANNEL_ID crée un
  // salon personnel ("🔊 Vocal de <pseudo>") dans la même catégorie et y
  // déplace la personne. Son créateur reçoit, sur CE salon précis et lui
  // seul, les permissions natives Discord Gérer les salons (renommer),
  // Déplacer des membres (déconnecter/kick) et Définir le statut du salon
  // — `@everyone` se voit refuser cette dernière explicitement, sinon
  // n'importe qui connecté au salon pourrait changer son statut via le
  // menu natif Discord, pas seulement son créateur. Un panneau de boutons
  // est en plus posté dans le chat du salon pour guider le créateur sans
  // qu'il ait besoin de connaître les menus natifs.
  client.on("voiceStateUpdate", async (oldState, newState) => {
    // Hub pro (Dev vérifié + Entreprise) : créé et publié par pro-bot.js au
    // démarrage, donc lu à la volée plutôt qu'au lancement de ce module.
    const proHubId = process.env.MOD_VOICE_HUB_PRO_CHANNEL_ID || null;
    if (!voiceHubChannelId && !proHubId) return;

    const joinedHub =
      newState.channelId &&
      newState.channelId !== oldState.channelId &&
      (newState.channelId === voiceHubChannelId || newState.channelId === proHubId);
    if (joinedHub) {
      const hubChannel = newState.channel;
      const member = newState.member;
      if (!hubChannel || !member) return;
      const everyoneId = hubChannel.guild.roles.everyone.id;
      const isPro = newState.channelId === proHubId;
      const proRoleIds = [process.env.DEV_ROLE, process.env.ENTREPRISE_ROLE_ID].filter(Boolean);
      const talk = [PermissionFlagsBits.Connect, PermissionFlagsBits.Speak, PermissionFlagsBits.UseVAD, PermissionFlagsBits.Stream];

      // Hub public : tout le monde doit pouvoir rejoindre et parler librement
      // (vocal ou push-to-talk) — explicitement autorisé pour @everyone, par-
      // dessus ce que la catégorie pourrait refuser. Hub pro : seuls Dev
      // vérifié et Entreprise voient/rejoignent, le rôle Membre est masqué
      // (la catégorie emploi lui donne la vue). Dans les deux cas,
      // SetVoiceChannelStatus reste refusé à @everyone (réservé au créateur).
      const accessOverwrites = isPro
        ? [
            { id: everyoneId, deny: [PermissionFlagsBits.Connect, PermissionFlagsBits.SetVoiceChannelStatus] },
            ...(memberRoleId ? [{ id: memberRoleId, deny: [PermissionFlagsBits.ViewChannel] }] : []),
            ...proRoleIds.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel, ...talk] })),
          ]
        : [{ id: everyoneId, allow: talk, deny: [PermissionFlagsBits.SetVoiceChannelStatus] }];
      const overwrites = categorySyncedOverwrites(hubChannel.parent, [
        ...accessOverwrites,
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.SetVoiceChannelStatus,
          ],
        },
      ]);

      const created = await hubChannel.guild.channels
        .create({
          name: `${isPro ? "💼 Vocal pro de" : "🔊 Vocal de"} ${member.displayName}`.slice(0, 100),
          type: ChannelType.GuildVoice,
          parent: hubChannel.parentId,
          permissionOverwrites: overwrites,
        })
        .catch((err) => {
          console.error("[modération] Échec création du salon vocal temporaire :", err);
          return null;
        });
      if (!created) return;

      tempVoiceOwners.set(created.id, member.id);
      tempVoiceAccess.set(created.id, isPro ? proRoleIds : [everyoneId]);
      await member.voice.setChannel(created).catch((err) => {
        console.error("[modération] Échec déplacement vers le salon vocal créé :", err);
      });
      await created.send(buildTempVoicePanel(member.id, false)).catch((err) => {
        console.error("[modération] Échec envoi du panneau du salon vocal temporaire :", err);
      });
      return;
    }

    // Quelqu'un quitte un salon vocal temporaire (ou le serveur vocal
    // entièrement, ou se fait kick) : si ça le laisse vide, il est supprimé aussitôt.
    if (oldState.channelId && oldState.channelId !== newState.channelId && tempVoiceOwners.has(oldState.channelId)) {
      const leftChannel =
        oldState.channel ?? (await oldState.guild.channels.fetch(oldState.channelId).catch(() => null));
      if (leftChannel) scheduleTempVoiceCleanup(leftChannel);
    }
  });

  // Logique de modération d'un message, partagée entre l'envoi initial
  // (messageCreate) et les modifications (messageUpdate) : sans ça, il
  // suffisait d'envoyer un message anodin puis de l'éditer pour contourner
  // l'anti-phishing et la modération de ton.
  // Applique un avertissement (compteur partagé, ban au 3ᵉ) et prévient la
  // personne : MP, ou dans le salon si ses MP sont fermés.
  async function strikeAndNotify(message, reason, example) {
    const outcome = await applyStrike({
      guildId: message.guild.id,
      userId: message.author.id,
      reason,
      example,
    });
    if (!outcome) return;

    if (outcome.banned) {
      await message.channel
        .send(
          `🔨 **${message.author.tag}** a été banni (${outcome.strikes}ᵉ infraction).\n` +
            `Motif : ${reason}`,
          { allowedMentions: { parse: [] } }
        )
        .catch(() => {});
    } else if (!outcome.dmSent) {
      // MP fermés : on prévient dans le salon à la place, pour que la
      // personne soit quand même informée.
      const warningText =
        `⚠️ Avertissement ${outcome.strikes}/${outcome.threshold} sur **${message.guild.name}**.\n` +
        `Motif : ${reason}\n` +
        (example ? `Exemple : *${example}*\n` : "") +
        `Prochaine infraction = bannissement.`;
      await message.channel
        .send(`${message.author} (MP fermés, avertissement ici) ${warningText}`)
        .catch(() => {});
    }
  }

  async function moderateMessage(message) {
    if (message.author.bot) return;
    if (!message.guild) return;

    // Fichiers dangereux (exécutables, exécutables cachés dans une image ou
    // une archive) : vérifiés AVANT le test "message vide", car un fichier
    // envoyé seul n'a pas de texte. Même compteur d'avertissements que la
    // modération de ton (3ᵉ = ban), personne n'est exempté : un compte staff
    // compromis est justement le scénario à couvrir.
    const fileReason = await findDangerousAttachment(message);
    if (fileReason) {
      await message.delete().catch(() => {});
      await strikeAndNotify(message, fileReason);
      return;
    }

    if (!message.content?.trim()) return;

    // Scam/phishing : ne touche pas au compteur d'avertissements classique
    // (pas une "erreur" au sens de la modération de ton habituelle). Si un
    // rôle quarantaine est configuré, la personne garde l'accès au serveur
    // (rôle Membre retiré, rôle quarantaine ajouté) et peut plaider son cas
    // dans le salon dédié plutôt que d'être bannie directement — sinon on
    // retombe sur l'ancien comportement (ban immédiat).
    const scamReason = findScamReason(message.content);
    if (scamReason) {
      await message.delete().catch(() => {});

      if (quarantineRoleId && message.member) {
        if (memberRoleId) {
          await message.member.roles.remove(memberRoleId).catch(() => {});
        }
        await message.member.roles.add(quarantineRoleId).catch((err) => {
          console.error("[modération] Échec ajout rôle quarantaine :", err);
        });

        const channelMention = quarantineChannel ? `${quarantineChannel}` : "le salon de quarantaine";
        await message.author
          .send(
            `🔒 Tu as été placé·e en quarantaine sur **${message.guild.name}**.\n` +
              `Motif : ${scamReason}\n` +
              `Tu peux en discuter avec le staff dans ${channelMention} pour faire lever la quarantaine.`
          )
          .catch(() => {});
        await message.channel
          .send(`🔒 **${message.author.tag}** a été mis·e en quarantaine.\nMotif : ${scamReason}`)
          .catch(() => {});
      } else {
        await message.author
          .send(`🔨 Tu as été banni de **${message.guild.name}**.\nMotif : ${scamReason}`)
          .catch(() => {});
        await message.guild.members
          .ban(message.author.id, { reason: `Anti-scam automatique : ${scamReason}` })
          .catch((err) => console.error("[modération] Échec du ban (anti-scam) :", err));
        await message.channel
          .send(`🔨 **${message.author.tag}** a été banni immédiatement.\nMotif : ${scamReason}`)
          .catch(() => {});
      }
      return;
    }

    // Pas de clé Gemini configurée : rien d'autre à vérifier, la modération
    // de ton n'a pas d'équivalent par règles.
    if (!gemini) return;

    let result;
    try {
      result = await gemini.moderate(message.content);
    } catch (err) {
      console.error("[modération] Erreur Gemini :", err);
      return;
    }

    if (!result.violation) return;

    await message.delete().catch(() => {});

    await strikeAndNotify(message, result.reason, result.example);
  }

  client.on("messageCreate", (message) => {
    moderateMessage(message).catch((err) => console.error("[modération] Erreur messageCreate :", err));
  });

  // Seuls les messages encore en cache (reçus depuis le démarrage du bot,
  // ~200 par salon) déclenchent messageUpdate — pas de Partials ici pour ne
  // pas changer le comportement des autres bots qui partagent ce Client.
  client.on("messageUpdate", async (oldMessage, newMessage) => {
    try {
      // Discord émet aussi messageUpdate quand il ajoute un aperçu de lien :
      // on ne reprend que les vrais changements de texte.
      if (oldMessage.content === newMessage.content) return;
      const message = newMessage.partial ? await newMessage.fetch().catch(() => null) : newMessage;
      if (!message) return;
      await moderateMessage(message);
    } catch (err) {
      console.error("[modération] Erreur messageUpdate :", err);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      // --- Boutons/modales/menu du salon vocal temporaire (créateur uniquement) ---
      if (interaction.isButton() && interaction.customId === TEMP_RENAME_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(TEMP_RENAME_MODAL_ID)
          .setTitle("Renommer le salon")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(TEMP_RENAME_INPUT_ID)
                .setLabel("Nouveau nom")
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === TEMP_RENAME_MODAL_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const newName = interaction.fields.getTextInputValue(TEMP_RENAME_INPUT_ID).trim().slice(0, 100);

        if (gemini) {
          const check = await gemini.moderateChannelLabel(newName).catch(() => ({ violation: false, reason: "" }));
          if (check.violation) {
            await interaction.reply({
              content: `🚫 Nom refusé (${check.reason || "contenu inapproprié"}). Choisis-en un autre.`,
              ephemeral: true,
            });
            return;
          }
        }

        await interaction.channel.setName(newName).catch((err) => {
          console.error("[modération] Échec renommage salon vocal temporaire :", err);
        });
        await interaction.reply({ content: `✅ Salon renommé en **${newName}**.`, ephemeral: true });
        return;
      }

      if (interaction.isButton() && interaction.customId === TEMP_KICK_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const others = interaction.channel.members.filter((m) => m.id !== interaction.user.id);
        if (others.size === 0) {
          await interaction.reply({ content: "Personne d'autre dans ce salon pour l'instant.", ephemeral: true });
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId(TEMP_KICK_SELECT_ID)
          .setPlaceholder("Qui déconnecter ?")
          .addOptions([...others.values()].slice(0, 25).map((m) => ({ label: m.displayName, value: m.id })));
        await interaction.reply({ components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === TEMP_KICK_SELECT_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const target = await interaction.guild.members.fetch(interaction.values[0]).catch(() => null);
        if (!target || target.voice.channelId !== interaction.channelId) {
          await interaction.update({ content: "Cette personne n'est plus dans le salon.", components: [] });
          return;
        }
        await target.voice.disconnect().catch((err) => {
          console.error("[modération] Échec déconnexion (kick salon vocal) :", err);
        });
        await interaction.update({ content: `✅ ${target.displayName} a été déconnecté·e.`, components: [] });
        return;
      }

      if (interaction.isButton() && interaction.customId === TEMP_STATUS_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(TEMP_STATUS_MODAL_ID)
          .setTitle("Statut du salon")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(TEMP_STATUS_INPUT_ID)
                .setLabel("Statut (laisse vide pour l'effacer)")
                .setStyle(TextInputStyle.Short)
                .setMaxLength(500)
                .setRequired(false)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === TEMP_STATUS_MODAL_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const status = interaction.fields.getTextInputValue(TEMP_STATUS_INPUT_ID).trim();

        if (status && gemini) {
          const check = await gemini.moderateChannelLabel(status).catch(() => ({ violation: false, reason: "" }));
          if (check.violation) {
            await interaction.reply({
              content: `🚫 Statut refusé (${check.reason || "contenu inapproprié"}). Choisis-en un autre.`,
              ephemeral: true,
            });
            return;
          }
        }

        await client.rest
          .put(Routes.channelVoiceStatus(interaction.channelId), { body: { status: status || null } })
          .catch((err) => {
            console.error("[modération] Échec mise à jour du statut du salon vocal :", err);
          });
        await interaction.reply({
          content: status ? `✅ Statut mis à jour : *${status}*` : "✅ Statut effacé.",
          ephemeral: true,
        });
        return;
      }

      if (interaction.isButton() && interaction.customId === TEMP_BAN_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const others = interaction.channel.members.filter((m) => m.id !== interaction.user.id);
        if (others.size === 0) {
          await interaction.reply({ content: "Personne d'autre dans ce salon pour l'instant.", ephemeral: true });
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId(TEMP_BAN_SELECT_ID)
          .setPlaceholder("Qui bannir de ce salon ?")
          .addOptions([...others.values()].slice(0, 25).map((m) => ({ label: m.displayName, value: m.id })));
        await interaction.reply({ components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === TEMP_BAN_SELECT_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const target = await interaction.guild.members.fetch(interaction.values[0]).catch(() => null);
        if (!target) {
          await interaction.update({ content: "Cette personne n'est plus disponible.", components: [] });
          return;
        }
        // Ban = bloque CE salon précis pour cette personne (overwrite Connect
        // refusé, ciblé sur son ID) en plus de la déconnexion immédiate si
        // elle y est encore — pas un ban serveur (ça reste réservé au staff
        // via le panneau de modération, PANEL_BAN_ID).
        if (target.voice.channelId === interaction.channelId) {
          await target.voice.disconnect().catch((err) => {
            console.error("[modération] Échec déconnexion (ban salon vocal) :", err);
          });
        }
        await interaction.channel.permissionOverwrites.edit(target.id, { Connect: false }).catch((err) => {
          console.error("[modération] Échec ban (salon vocal) :", err);
        });
        await interaction.update({ content: `✅ ${target.displayName} a été banni·e de ce salon.`, components: [] });
        return;
      }

      if (interaction.isButton() && interaction.customId === TEMP_LOCK_ID) {
        if (!isTempVoiceOwner(interaction)) {
          await interaction.reply({ content: "Seul·e le créateur de ce salon peut faire ça.", ephemeral: true });
          return;
        }
        const channel = interaction.channel;
        const locked = isTempVoiceLocked(channel);
        for (const target of tempVoiceAccessTargets(channel)) {
          await channel.permissionOverwrites.edit(target, { Connect: locked }).catch((err) => {
            console.error(`[modération] Échec ${locked ? "réouverture" : "fermeture"} du salon vocal :`, err);
          });
        }
        // On édite le panneau existant au lieu de répondre par un nouveau
        // message : sinon chaque fermeture/ouverture ajoute un message dans
        // le chat du salon et ça finit par saturer.
        await interaction.update(buildTempVoicePanel(interaction.user.id, !locked));
        return;
      }

      // --- Boutons/menu du panneau admin ---
      if (interaction.isButton() && interaction.customId === PANEL_BAN_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
          await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
          return;
        }
        const select = new UserSelectMenuBuilder().setCustomId(PANEL_BAN_SELECT_ID).setPlaceholder("Qui bannir ?");
        await interaction.reply({ components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
        return;
      }

      if (interaction.isUserSelectMenu() && interaction.customId === PANEL_BAN_SELECT_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
          await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
          return;
        }
        await doBan(interaction, interaction.users.first(), null);
        return;
      }

      if (interaction.isButton() && interaction.customId === PANEL_BAN_LIST_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
          await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
          return;
        }
        await doBanList(interaction);
        return;
      }

      if (interaction.isButton() && interaction.customId === PANEL_UNBAN_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
          await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(PANEL_UNBAN_MODAL_ID)
          .setTitle("Débannir un membre")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(PANEL_UNBAN_INPUT_ID)
                .setLabel("ID Discord à débannir (copie-le depuis la liste)")
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === PANEL_UNBAN_MODAL_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
          await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
          return;
        }
        const id = interaction.fields.getTextInputValue(PANEL_UNBAN_INPUT_ID).trim();
        await doDeban(interaction, id);
        return;
      }

      if (interaction.isUserSelectMenu() && interaction.customId === PANEL_LIFT_QUARANTINE_ID) {
        if (!hasPerm(interaction, PermissionFlagsBits.ManageRoles)) {
          await interaction.reply({ content: "Il te faut la permission Gérer les rôles pour faire ça.", ephemeral: true });
          return;
        }
        await doLiftQuarantine(interaction, interaction.users.first());
        return;
      }

      // --- Avertissements : voir / ajouter / retirer (panneau modération + panneau tickets) ---
      const warnId = interaction.customId ?? "";
      if (warnId.startsWith("mod_warn_")) {
        if (!canManageWarnings(interaction)) {
          await interaction.reply({ content: "Réservé au staff.", ephemeral: true });
          return;
        }
        const staffName = interaction.user.tag ?? interaction.user.username;

        if (interaction.isButton() && warnId === WARN_OPEN_ID) {
          await interaction.reply({ ...buildWarnHome(), ephemeral: true });
          return;
        }
        if (interaction.isButton() && warnId === WARN_BACK_ID) {
          await interaction.update(buildWarnHome());
          return;
        }
        if (interaction.isUserSelectMenu() && warnId === WARN_USER_ID) {
          await interaction.update(buildWarnMember(interaction.values[0]));
          return;
        }
        if (interaction.isStringSelectMenu() && warnId === WARN_PICK_ID) {
          await interaction.update(buildWarnMember(interaction.values[0]));
          return;
        }

        if (interaction.isButton() && warnId === WARN_SEARCH_ID) {
          const modal = new ModalBuilder()
            .setCustomId(WARN_SEARCH_MODAL_ID)
            .setTitle("Chercher un membre")
            .addComponents(
              new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                  .setCustomId(WARN_SEARCH_INPUT_ID)
                  .setLabel("Pseudo, mention ou ID du membre")
                  .setStyle(TextInputStyle.Short)
                  .setMaxLength(100)
                  .setRequired(true)
              )
            );
          await interaction.showModal(modal);
          return;
        }
        if (interaction.isModalSubmit() && warnId === WARN_SEARCH_MODAL_ID) {
          const query = interaction.fields.getTextInputValue(WARN_SEARCH_INPUT_ID).trim();
          const respond = (payload) =>
            interaction.isFromMessage() ? interaction.update(payload) : interaction.reply({ ...payload, ephemeral: true });
          const idMatch = query.match(/^<@!?(\d{15,25})>$/) ?? query.match(/^(\d{15,25})$/);
          if (idMatch) {
            await respond(buildWarnMember(idMatch[1]));
            return;
          }
          const results = await interaction.guild.members
            .search({ query: query.replace(/^@/, ""), limit: 25 })
            .catch((err) => {
              console.error("[modération] Recherche de membre impossible :", err.message);
              return null;
            });
          const found = results ? [...results.values()].filter((m) => !m.user.bot) : [];
          if (found.length === 0) {
            await respond({ ...buildWarnHome(), content: "Aucun membre trouvé. Essaie un autre pseudo ou l'ID." });
            return;
          }
          if (found.length === 1) {
            await respond(buildWarnMember(found[0].id));
            return;
          }
          const select = new StringSelectMenuBuilder()
            .setCustomId(WARN_PICK_ID)
            .setPlaceholder("Plusieurs membres trouvés — choisis")
            .addOptions(
              found.slice(0, 25).map((m) => ({
                label: (m.displayName ?? m.user.username).slice(0, 100),
                description: `@${m.user.username}`.slice(0, 100),
                value: m.id,
              }))
            );
          await respond({
            content: `${found.length} membres correspondent :`,
            embeds: [],
            components: [new ActionRowBuilder().addComponents(select)],
          });
          return;
        }

        // Ajout : demande un motif, puis passe par applyStrike (même compteur,
        // même MP, ban au seuil) pour ne jamais diverger des avertissements automatiques.
        if (interaction.isButton() && warnId.startsWith(WARN_ADD_PREFIX)) {
          const userId = warnId.slice(WARN_ADD_PREFIX.length);
          const modal = new ModalBuilder()
            .setCustomId(`${WARN_ADD_MODAL_PREFIX}${userId}`)
            .setTitle("Ajouter un avertissement")
            .addComponents(
              new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                  .setCustomId(WARN_REASON_INPUT_ID)
                  .setLabel("Motif (envoyé à la personne en MP)")
                  .setStyle(TextInputStyle.Paragraph)
                  .setMaxLength(300)
                  .setRequired(false)
              )
            );
          await interaction.showModal(modal);
          return;
        }
        if (interaction.isModalSubmit() && warnId.startsWith(WARN_ADD_MODAL_PREFIX)) {
          const userId = warnId.slice(WARN_ADD_MODAL_PREFIX.length);
          const typed = interaction.fields.getTextInputValue(WARN_REASON_INPUT_ID).trim();
          const reason = typed || "Avertissement donné par le staff";
          const outcome = await applyStrike({ guildId: interaction.guild.id, userId, reason: `${reason} (par ${staffName})` });
          let note;
          if (!outcome) note = "❌ Impossible d'ajouter l'avertissement.";
          else if (outcome.banned) note = `🔨 <@${userId}> a atteint ${outcome.strikes}/${outcome.threshold} : banni.`;
          else note = `➕ Avertissement ajouté (${outcome.strikes}/${outcome.threshold})${outcome.dmSent ? "" : " — MP fermés, la personne n'a pas été prévenue"}.`;
          console.log(`[modération] ${staffName} a ajouté un avertissement à ${userId} (${reason}).`);
          const payload = buildWarnMember(userId, note);
          if (interaction.isFromMessage()) await interaction.update(payload);
          else await interaction.reply({ ...payload, ephemeral: true });
          return;
        }

        if (interaction.isButton() && warnId.startsWith(WARN_REMOVE_PREFIX)) {
          const userId = warnId.slice(WARN_REMOVE_PREFIX.length);
          const before = getStrikes(userId);
          setStrikes(userId, before - 1);
          console.log(`[modération] ${staffName} a retiré un avertissement à ${userId} (${before} → ${getStrikes(userId)}).`);
          await interaction.update(buildWarnMember(userId, before > 0 ? "➖ Un avertissement retiré." : undefined));
          return;
        }
        if (interaction.isButton() && warnId.startsWith(WARN_RESET_PREFIX)) {
          const userId = warnId.slice(WARN_RESET_PREFIX.length);
          setStrikes(userId, 0);
          console.log(`[modération] ${staffName} a remis à zéro les avertissements de ${userId}.`);
          await interaction.update(buildWarnMember(userId, "🧹 Avertissements remis à zéro."));
          return;
        }
      }

      // --- Commandes slash ---
      if (!interaction.isChatInputCommand()) return;
      if (!["ban", "ban-liste", "deban", "quarantaine-lever"].includes(interaction.commandName)) return;

      if (interaction.commandName === "quarantaine-lever") {
        if (!hasPerm(interaction, PermissionFlagsBits.ManageRoles)) {
          await interaction.reply({ content: "Il te faut la permission Gérer les rôles pour faire ça.", ephemeral: true });
          return;
        }
        await doLiftQuarantine(interaction, interaction.options.getUser("joueur", true));
        return;
      }

      if (!hasPerm(interaction, PermissionFlagsBits.BanMembers)) {
        await interaction.reply({ content: "Il te faut la permission Bannir des membres pour faire ça.", ephemeral: true });
        return;
      }

      if (interaction.commandName === "ban") {
        await doBan(interaction, interaction.options.getUser("joueur", true), interaction.options.getString("raison"));
        return;
      }

      if (interaction.commandName === "ban-liste") {
        await doBanList(interaction);
        return;
      }

      if (interaction.commandName === "deban") {
        await doDeban(interaction, interaction.options.getString("id", true).trim());
      }
    } catch (err) {
      console.error("[modération] Erreur interaction :", err);
      const payload = { content: "Une erreur est survenue.", ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  // Le login n'est pas fait ici : tickets-bot.js attache ses propres
  // listeners sur ce même `client` (même compte Discord, pas de second
  // bot/token) avant que la connexion ne s'ouvre — c'est index.js qui
  // appelle `.login()`, une fois les deux branchés dessus.
  return { applyStrike, client, discordToken };
}

module.exports = { startModerationBot };
