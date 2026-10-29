"use strict";

// Système de niveaux — s'attache au Client de moderation-bot.js (comme tickets-bot,
// antiraid-bot, etc.) : pas de token ni de connexion séparés.
//
// Sources d'XP :
//   - messages      : MSG_XP, 1 fois par MSG_COOLDOWN_MS (anti-spam)
//   - vocal         : VOICE_XP_PER_MIN / minute, seulement si >= 2 humains dans le salon,
//                     pas en AFK, pas sourd
//   - repo posté    : awardRepoPost(userId)      -> à appeler depuis repo-store-bot / repo-flex-bot
//   - top 3 repos   : awardRankBonus(userId, position) -> quand un repo entre dans le top 3
// Le rôle DEV_ROLE multiplie TOUT l'XP gagné par DEV_MULTIPLIER (x2).
// Un rôle "Niveau N" est créé à la demande et remplace le précédent à chaque montée.

const fs = require("fs");
const path = require("path");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits,
} = require("discord.js");
const supabaseSync = require("./supabase-sync");
const { ensureEntrepriseRole } = require("./entreprise-role");

// --- Réglages -------------------------------------------------------------
const DEFAULT_INFO_CHANNEL_ID = "1563283010789314591";
const MSG_XP = 15;
const MSG_MIN_LENGTH = 5;
const MSG_COOLDOWN_MS = 60 * 1000;
const VOICE_XP_PER_MIN = 6;
const REPO_POST_XP = 150;
const RANKING_BONUS_XP = [500, 300, 150]; // 1er, 2e, 3e du classement des repos
const REFERRAL_XP_REWARD = Math.max(0, parseInt(process.env.REFERRAL_XP_REWARD, 10) || 200);
const DEV_MULTIPLIER = 2;
const MAX_ROLE_LEVEL = Math.max(1, parseInt(process.env.LEVEL_MAX_ROLE, 10) || 30); // au-delà, la personne garde le rôle du niveau max
const SUMMARY_BUTTON_ID = "levels_summary";
const CLOSE_BUTTON_ID = "levels_close";

// Palier qui débloque la catégorie "Niveau 10+" (en plus des rôles Dev /
// Recherche de dev, qui y ont accès indépendamment du niveau — cf. règlement).
const LEVEL10_UNLOCK = 10;
const LEVEL10_ROLE_NAME = "🔓 Niveau 10+";
const LEVEL10_CATEGORY_NAME = "🔓 NIVEAU 10+";
const LEVEL10_CHANNEL_NAME = "discussion-10";
const DEV_ONLY_CATEGORY_NAME = "🛠️ DEV ONLY";
const DEV_ONLY_CHANNEL_NAME = "discussion-dev";

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "levels.json");

const TIER_COLORS = [0x95a5a6, 0x2ecc71, 0x3498db, 0x9b59b6, 0xe67e22, 0xf1c40f];

// --- État (persisté sur disque, écriture atomique, ne jette jamais) ----------
// level10RoleId/level10CategoryId/etc. restent HORS de `roles` (qui ne doit
// contenir que les rôles "Niveau N" par palier) : syncLevelRole traite tout
// id présent dans `roles` comme un rôle de palier à retirer en cas de montée
// de niveau, et retirerait donc le déblocage "Niveau 10+" à chaque level up.
let state = {
  users: {},
  roles: {},
  infoMessageId: null,
  level10RoleId: null,
  level10CategoryId: null,
  level10ChannelId: null,
  devOnlyCategoryId: null,
  devOnlyChannelId: null,
};
let dirty = false;

function loadState() {
  try {
    const p = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    state = {
      users: p.users || {},
      roles: p.roles || {},
      infoMessageId: p.infoMessageId || null,
      level10RoleId: p.level10RoleId || null,
      level10CategoryId: p.level10CategoryId || null,
      level10ChannelId: p.level10ChannelId || null,
      devOnlyCategoryId: p.devOnlyCategoryId || null,
      devOnlyChannelId: p.devOnlyChannelId || null,
    };
  } catch (err) {
    if (err.code !== "ENOENT") console.error("[niveaux] Lecture de data/levels.json impossible :", err);
  }
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, DATA_FILE);
    dirty = false;
  } catch (err) {
    console.error("[niveaux] Écriture de data/levels.json impossible :", err);
  }
}

function userOf(id) {
  if (!state.users[id]) {
    state.users[id] = { xp: 0, msgs: 0, voiceMin: 0, repos: 0, rankXp: 0, lastMsgAt: 0 };
  }
  return state.users[id];
}

// --- Courbe de niveaux ------------------------------------------------------
// XP nécessaire pour passer du niveau n au niveau n+1.
function xpToNext(level) {
  return 5 * level * level + 50 * level + 100;
}

function levelFromXp(totalXp) {
  let level = 0;
  let rem = totalXp;
  while (rem >= xpToNext(level)) {
    rem -= xpToNext(level);
    level++;
  }
  return { level, into: rem, needed: xpToNext(level) };
}

// --- Contexte runtime (rempli au démarrage) ----------------------------------
let ctx = null; // { client, guild, devRoleId, announceChannelId }

// Lecture tardive : le rôle Dev peut être créé automatiquement par dev-role-bot après le démarrage.
const currentDevRoleId = () => process.env.DEV_ROLE || ctx?.devRoleId || null;
const isDev = (member) => Boolean(currentDevRoleId()) && member.roles.cache.has(currentDevRoleId());

// --- Rôles de niveau ----------------------------------------------------------
const roleCreations = new Map(); // évite de créer 2 fois le même rôle en parallèle

async function ensureLevelRole(guild, level) {
  const known = state.roles[level] && guild.roles.cache.get(state.roles[level]);
  if (known) return known;
  if (roleCreations.has(level)) return roleCreations.get(level);

  const p = guild.roles
    .create({
      name: `Niveau ${level}`,
      colors: { primaryColor: TIER_COLORS[Math.max(0, Math.min(Math.floor((level - 1) / 5), TIER_COLORS.length - 1))] },
      reason: "Système de niveaux",
    })
    .then((role) => {
      state.roles[level] = role.id;
      saveState();
      return role;
    })
    .finally(() => roleCreations.delete(level));
  roleCreations.set(level, p);
  return p;
}

async function syncLevelRole(member, level) {
  const target = Math.min(level, MAX_ROLE_LEVEL);
  if (target < 0) return;
  // Pas de rôle de niveau tant que la personne n'est pas Membre (règles acceptées).
  if (ctx?.verifiedRoleId && !member.roles.cache.has(ctx.verifiedRoleId)) return;
  const role = await ensureLevelRole(member.guild, target);
  const levelRoleIds = new Set(Object.values(state.roles));
  const stale = member.roles.cache.filter((r) => r.id !== role.id && levelRoleIds.has(r.id));
  if (stale.size) await member.roles.remove([...stale.keys()], "Changement de niveau");
  if (!member.roles.cache.has(role.id)) await member.roles.add(role, "Changement de niveau");
}

// Au démarrage : donne à chaque Membre le rôle de son niveau (Niveau 0 s'il n'a pas encore d'XP).
// Liste les membres par REST (guild.members.list) — pas de requête gateway (opcode 8), qui entrerait
// en conflit avec le fetch des stats de l'anti-raid. Ne touche à rien si le rôle est déjà bon.
async function resyncAllRoles(guild) {
  const verifiedRoleId = ctx?.verifiedRoleId;
  const members = [];
  try {
    let after;
    for (;;) {
      const batch = await guild.members.list({ limit: 1000, after });
      if (!batch.size) break;
      members.push(...batch.values());
      after = batch.lastKey();
      if (batch.size < 1000) break;
    }
  } catch (err) {
    console.error("[niveaux] Impossible de lister les membres pour resynchroniser les rôles :", err);
    return;
  }

  const stats = { total: members.length, nonMembres: 0, ok: 0, corriges: 0, erreurs: 0 };
  for (const member of members) {
    if (member.user.bot) continue;
    if (verifiedRoleId && !member.roles.cache.has(verifiedRoleId)) {
      stats.nonMembres++;
      continue;
    }
    const u = state.users[member.id];
    const rawLevel = u ? levelFromXp(u.xp).level : 0;
    const level = Math.min(rawLevel, MAX_ROLE_LEVEL);
    if (rawLevel >= LEVEL10_UNLOCK) {
      await grantLevel10Unlock(member).catch((err) => console.error(`[niveaux] Déblocage niveau 10 (resync) pour ${member.id} :`, err));
    }
    const expected = state.roles[level];
    if (expected && member.roles.cache.has(expected)) {
      stats.ok++;
      continue;
    }
    try {
      await syncLevelRole(member, level);
      stats.corriges++;
    } catch (err) {
      stats.erreurs++;
      console.error(`[niveaux] Resynchronisation du rôle impossible pour ${member.id} (niveau ${level}) :`, err);
    }
  }
  console.log(
    `[niveaux] Resync : ${stats.total} comptes — ${stats.nonMembres} pas encore Membre, ` +
      `${stats.ok} déjà bons, ${stats.corriges} corrigés, ${stats.erreurs} erreurs.`
  );
}

// --- Déblocage "Niveau 10+" (+ salon "Dev only") --------------------------------
// Rôle permanent : une fois obtenu il n'est jamais retiré, contrairement aux
// rôles "Niveau N" qui, eux, changent à chaque palier (voir syncLevelRole).
async function ensureLevel10Role(guild) {
  const known = state.level10RoleId && guild.roles.cache.get(state.level10RoleId);
  if (known) return known;
  const role = await guild.roles.create({
    name: LEVEL10_ROLE_NAME,
    color: 0xf1c40f,
    reason: "Déblocage niveau 10",
  });
  state.level10RoleId = role.id;
  saveState();
  return role;
}

async function grantLevel10Unlock(member) {
  const role = await ensureLevel10Role(member.guild);
  if (!member.roles.cache.has(role.id)) {
    await member.roles.add(role, "Niveau 10 atteint");
  }
}

function norm(name) {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
}

// Catégorie créée de toutes pièces (pas de retrofit sur une catégorie existante,
// donc pas besoin du merge bit-à-bit que fait moderation-bot.js pour ses salons
// vocaux temporaires) : on pose directement les overwrites qu'on veut.
async function ensureRestrictedArea({ guild, categoryName, channelName, storedCategoryKey, storedChannelKey, roleIds }) {
  if (!roleIds.length) return;

  let category = state[storedCategoryKey] && guild.channels.cache.get(state[storedCategoryKey]);
  if (!category) category = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && norm(c.name) === norm(categoryName));
  if (!category) {
    category = await guild.channels.create({ name: categoryName, type: ChannelType.GuildCategory });
  }
  if (state[storedCategoryKey] !== category.id) {
    state[storedCategoryKey] = category.id;
    saveState();
  }

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    ...roleIds.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] })),
  ];
  await category.permissionOverwrites.set(overwrites, "Accès restreint (niveau/role)");

  let channel = state[storedChannelKey] && guild.channels.cache.get(state[storedChannelKey]);
  if (!channel) channel = category.children?.cache?.find((c) => norm(c.name) === norm(channelName));
  if (!channel) {
    channel = await guild.channels.create({ name: channelName, type: ChannelType.GuildText, parent: category.id });
  } else if (channel.parentId !== category.id) {
    await channel.setParent(category.id, { lockPermissions: false });
  }
  await channel.permissionOverwrites.set(overwrites, "Accès restreint (niveau/role)");
  if (state[storedChannelKey] !== channel.id) {
    state[storedChannelKey] = channel.id;
    saveState();
  }
}

/** Niveau 10+ : accessible aussi aux rôles Dev et Recherche de dev (voir règlement), pas seulement par le niveau. */
async function ensureLevel10Area(guild, extraRoleIds) {
  const roleIds = [state.level10RoleId, ...extraRoleIds].filter(Boolean);
  await ensureRestrictedArea({
    guild,
    categoryName: LEVEL10_CATEGORY_NAME,
    channelName: LEVEL10_CHANNEL_NAME,
    storedCategoryKey: "level10CategoryId",
    storedChannelKey: "level10ChannelId",
    roleIds,
  }).catch((err) => console.error("[niveaux] Catégorie Niveau 10+ :", err));
}

/** Dev only : rôle Dev (DEV_ROLE) et rôle Entreprise — pas Recherche de dev ni le niveau. */
async function ensureDevOnlyArea(guild, devRoleId) {
  if (!devRoleId) {
    console.log("[niveaux] DEV_ROLE absent — salon Dev only non créé pour l'instant.");
    return;
  }
  const entrepriseRoleId = await ensureEntrepriseRole(guild);
  await ensureRestrictedArea({
    guild,
    categoryName: DEV_ONLY_CATEGORY_NAME,
    channelName: DEV_ONLY_CHANNEL_NAME,
    storedCategoryKey: "devOnlyCategoryId",
    storedChannelKey: "devOnlyChannelId",
    roleIds: [devRoleId, entrepriseRoleId].filter(Boolean),
  }).catch((err) => console.error("[niveaux] Catégorie Dev only :", err));
}

// --- Attribution d'XP ----------------------------------------------------------
async function addXp(member, baseXp, onCounted) {
  if (!member || member.user.bot) return 0;
  const gain = Math.round(baseXp * (isDev(member) ? DEV_MULTIPLIER : 1));
  const u = userOf(member.id);
  const before = levelFromXp(u.xp).level;
  u.xp += gain;
  if (onCounted) onCounted(u, gain);
  dirty = true;

  const after = levelFromXp(u.xp).level;
  if (after > before) {
    console.log(`[niveaux] ${member.user.tag} : niveau ${before} -> ${after} (${u.xp} XP)`);
    saveState();
    try {
      await syncLevelRole(member, after);
    } catch (err) {
      console.error(`[niveaux] Rôle de niveau impossible pour ${member.id} :`, err);
    }
    if (after >= LEVEL10_UNLOCK && before < LEVEL10_UNLOCK) {
      await grantLevel10Unlock(member).catch((err) => console.error(`[niveaux] Déblocage niveau 10 impossible pour ${member.id} :`, err));
    }
    announceLevelUp(member, after).catch(() => {});
    supabaseSync
      .logActivity("level_up", { discordId: member.id, username: member.user.username, level: after })
      .catch(() => {});
  }
  return gain;
}

async function announceLevelUp(member, level) {
  if (!ctx?.announceChannelId) return;
  const channel = await ctx.client.channels.fetch(ctx.announceChannelId).catch(() => null);
  if (channel?.isTextBased()) {
    await channel.send({
      content: `🎉 ${member} passe **niveau ${level}** !`,
      allowedMentions: { users: [member.id] },
    });
  }
}

// --- API exportée pour les bots de repos -----------------------------------------
async function memberById(userId) {
  if (!ctx) return null;
  return ctx.guild.members.fetch(userId).catch(() => null);
}

/** À appeler quand quelqu'un poste un repo (repo-store-bot / repo-flex-bot). */
async function awardRepoPost(userId) {
  const member = await memberById(userId);
  if (!member) return 0;
  return addXp(member, REPO_POST_XP, (u) => {
    u.repos++;
  });
}

/**
 * À appeler quand un repo ENTRE dans le top 3 du classement (position 1, 2 ou 3).
 * Renvoie l'XP réellement gagné (bonus dev inclus).
 */
async function awardRankBonus(userId, position) {
  const base = RANKING_BONUS_XP[position - 1];
  if (!base) return 0;
  const member = await memberById(userId);
  if (!member) return 0;
  return addXp(member, base, (u, gain) => {
    u.rankXp += gain;
  });
}

/** À appeler par referral-bot.js quand un nouveau membre rejoint via un lien de parrainage. */
async function awardReferral(inviterUserId) {
  const member = await memberById(inviterUserId);
  if (!member) return 0;
  return addXp(member, REFERRAL_XP_REWARD, () => {});
}

// --- XP vocal ---------------------------------------------------------------------
async function voiceTick(guild) {
  const byChannel = new Map();
  for (const vs of guild.voiceStates.cache.values()) {
    if (!vs.channelId || !vs.member || vs.member.user.bot) continue;
    if (vs.channelId === guild.afkChannelId) continue;
    if (!byChannel.has(vs.channelId)) byChannel.set(vs.channelId, []);
    byChannel.get(vs.channelId).push(vs);
  }
  for (const list of byChannel.values()) {
    if (list.length < 2) continue; // seul dans un vocal = pas d'XP (anti-farm)
    for (const vs of list) {
      if (vs.selfDeaf || vs.serverDeaf) continue;
      await addXp(vs.member, VOICE_XP_PER_MIN, (u) => {
        u.voiceMin++;
      });
    }
  }
}

// --- Embeds -------------------------------------------------------------------------
function progressBar(into, needed, size = 12) {
  const filled = Math.max(0, Math.min(size, Math.floor((into / needed) * size)));
  return "█".repeat(filled) + "░".repeat(size - filled);
}

function buildInfoEmbed(guild) {
  const devLine = currentDevRoleId()
    ? `Si tu as le rôle <@&${currentDevRoleId()}>, tu gagnes **×${DEV_MULTIPLIER} d'XP** sur tout (messages, vocal, repos) et tu montes donc 2× plus vite.`
    : "Un bonus ×2 existe pour le rôle dev (non configuré pour l'instant).";
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("📈 Système de niveaux")
    .setDescription(
      "Plus tu es actif sur le serveur, plus tu gagnes d'XP. Ton niveau monte, et ton rôle **Niveau N** change automatiquement à chaque palier."
    )
    .addFields(
      {
        name: "💬 Messages",
        value: `**${MSG_XP} XP** par message (1 fois par minute max, minimum ${MSG_MIN_LENGTH} caractères — le spam ne rapporte rien).`,
      },
      {
        name: "🔊 Vocal",
        value: `**${VOICE_XP_PER_MIN} XP / minute** passée en vocal à au moins 2 personnes. Seul, en AFK ou micro/casque coupé côté sourd : rien.`,
      },
      {
        name: "💻 Repos",
        value: `**${REPO_POST_XP} XP** par repo posté. Et un bonus quand tes repos finissent dans le classement des meilleurs repos : 🥇 **${RANKING_BONUS_XP[0]}** · 🥈 **${RANKING_BONUS_XP[1]}** · 🥉 **${RANKING_BONUS_XP[2]}** XP.`,
      },
      { name: "🛠️ Bonus dev", value: devLine },
      {
        name: "🏅 Rôles",
        value: `Dès que tu es **Membre**, tu reçois le rôle **Niveau 0**. Ensuite, un rôle par niveau jusqu'à **Niveau ${MAX_ROLE_LEVEL}** : il remplace le précédent à chaque montée.`,
      },
      {
        name: "📊 Ton résumé",
        value: "Clique sur **Récap** ci-dessous : ton niveau, ton XP, tes heures de vocal, tes messages envoyés et tes repos. Visible uniquement par toi, avec un bouton **Fermer** pour le masquer.",
      }
    )
    .setFooter({ text: guild.name, iconURL: guild.iconURL() || undefined });
}

function buildSummaryEmbed(member) {
  const u = userOf(member.id);
  const { level, into, needed } = levelFromXp(u.xp);
  const rank =
    Object.entries(state.users)
      .sort((a, b) => b[1].xp - a[1].xp)
      .findIndex(([id]) => id === member.id) + 1;
  const nextRoleLevel = Math.min(level + 1, MAX_ROLE_LEVEL);
  const hours = Math.floor(u.voiceMin / 60);
  const mins = u.voiceMin % 60;

  return new EmbedBuilder()
    .setColor(isDev(member) ? 0xf1c40f : 0x5865f2)
    .setAuthor({ name: member.displayName, iconURL: member.displayAvatarURL() })
    .setTitle(`Niveau ${level}`)
    .setDescription(`\`${progressBar(into, needed)}\`  **${into} / ${needed} XP** vers le niveau ${level + 1}`)
    .addFields(
      { name: "XP total", value: String(u.xp), inline: true },
      { name: "Classement", value: rank ? `#${rank}` : "—", inline: true },
      { name: "Prochain rôle", value: level >= MAX_ROLE_LEVEL ? "Niveau max atteint 🎖️" : `Niveau ${nextRoleLevel}`, inline: true },
      {
        name: "Ton activité",
        value:
          `💬 ${u.msgs} messages comptés\n` +
          `🔊 ${hours} h ${mins} min en vocal\n` +
          `💻 ${u.repos} repo(s) posté(s)\n` +
          `🏆 ${u.rankXp} XP de bonus classement repos`,
      },
      {
        name: "Bonus dev",
        value: isDev(member) ? `Actif — ×${DEV_MULTIPLIER} sur tout ton XP 🛠️` : "Inactif",
      }
    );
}

// --- Message permanent du salon d'explication --------------------------------------------
async function ensureInfoMessage(guild, channelId) {
  const channel = await guild.channels.fetch(channelId).catch((err) => {
    console.error(`[niveaux] Salon ${channelId} introuvable ou inaccessible :`, err);
    return null;
  });
  if (!channel?.isTextBased()) return;

  const payload = {
    content: "@everyone",
    allowedMentions: { parse: ["everyone"] },
    embeds: [buildInfoEmbed(guild)],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(SUMMARY_BUTTON_ID).setLabel("Récap").setEmoji("📊").setStyle(ButtonStyle.Primary)
      ),
    ],
  };

  if (state.infoMessageId) {
    const existing = await channel.messages.fetch(state.infoMessageId).catch(() => null);
    if (existing) {
      await existing.edit(payload).catch((err) => console.error("[niveaux] Édition du message d'info impossible :", err));
      return;
    }
  }
  const sent = await channel.send(payload).catch((err) => {
    console.error("[niveaux] Envoi du message d'info impossible :", err);
    return null;
  });
  if (sent) {
    state.infoMessageId = sent.id;
    saveState();
  }
}

// --- Démarrage ---------------------------------------------------------------------------------
function startLevelsBot(modBot) {
  if (!modBot?.client) return;
  const client = modBot.client;
  const infoChannelId = process.env.LEVEL_CHANNEL || DEFAULT_INFO_CHANNEL_ID;
  if (!process.env.LEVEL_CHANNEL) console.log("[niveaux] LEVEL_CHANNEL absent — salon par défaut utilisé.");
  const devRoleId = process.env.DEV_ROLE || null;
  const verifiedRoleId = process.env.WELCOME_VERIFIED_ROLE_ID || null;
  if (!verifiedRoleId) console.log("[niveaux] WELCOME_VERIFIED_ROLE_ID absent — Niveau 0 donné à tout le monde dès l'arrivée.");
  if (!devRoleId) console.log("[niveaux] DEV_ROLE absent — le rôle Dev sera créé par le ticket Dev, le bonus ×2 s'activera ensuite.");

  loadState();

  client.once("clientReady", async () => {
    const guild = client.guilds.cache.first();
    if (!guild) {
      console.error("[niveaux] Aucun serveur trouvé — système de niveaux inactif.");
      return;
    }
    ctx = { client, guild, devRoleId, verifiedRoleId, announceChannelId: process.env.LEVELS_ANNOUNCE_CHANNEL_ID || null };

    await ensureInfoMessage(guild, infoChannelId);
    // Attendu (pas fire-and-forget) avant le premier push Supabase : c'est ce
    // qui liste tout le monde par REST et peuple guild.members.cache — sans
    // l'attendre, le tout premier backfill partait avec un cache à moitié
    // vide et l'annuaire du site affichait "Membre" sans pseudo/avatar pour
    // quiconque le bot n'avait pas encore croisé depuis son démarrage.
    await resyncAllRoles(guild).catch((err) => console.error("[niveaux] resyncAllRoles :", err));
    ensureLevel10Area(guild, [process.env.RECHERCHE_DEV_ROLE_ID, currentDevRoleId()]);
    ensureDevOnlyArea(guild, currentDevRoleId());

    const syncAllToSupabase = () => {
      // Part de TOUS les membres actuels (guild.members.cache, peuplé en
      // intégralité par resyncAllRoles() au démarrage et tenu à jour par les
      // events gateway ensuite), pas de state.users — quelqu'un qui n'a
      // encore jamais parlé/été en vocal n'a pas d'entrée dans state.users
      // mais doit quand même apparaître dans l'annuaire du site (Niveau 0).
      // state.users garde l'XP de tout le monde à vie, y compris ceux partis
      // depuis : upsertLevels() remplace tout à chaque appel, donc un départ
      // disparaît bien du site au tick suivant plutôt que d'y rester bloqué.
      const rows = [];
      for (const member of guild.members.cache.values()) {
        if (member.user.bot) continue;
        const u = state.users[member.id] || { xp: 0, msgs: 0, voiceMin: 0, repos: 0, rankXp: 0 };
        rows.push({
          discord_id: member.id,
          xp: u.xp,
          msgs: u.msgs,
          voice_min: u.voiceMin,
          repos: u.repos,
          rank_xp: u.rankXp,
          level: levelFromXp(u.xp).level,
          discord_username: member.user.username,
          avatar_url: member.displayAvatarURL({ size: 128 }),
        });
      }
      return supabaseSync.upsertLevels(rows).catch((err) => console.error("[niveaux] Synchro Supabase :", err));
    };
    // Backfill au démarrage : sans ça, un compte dont l'XP n'a pas bougé
    // depuis le dernier redémarrage (`dirty` resterait false) ne remonterait
    // JAMAIS vers Supabase, même après avoir activé SUPABASE_URL/
    // SUPABASE_SERVICE_ROLE_KEY — le site afficherait indéfiniment "Niveau 0".
    syncAllToSupabase();

    setInterval(() => voiceTick(guild).catch((err) => console.error("[niveaux] Tick vocal :", err)), 60 * 1000);
    setInterval(() => {
      if (!dirty) return;
      saveState();
      syncAllToSupabase();
    }, 30 * 1000);
    console.log("[niveaux] Système de niveaux démarré.");
  });

  const giveCurrentLevelRole = async (member) => {
    const u = state.users[member.id];
    await syncLevelRole(member, u ? levelFromXp(u.xp).level : 0);
  };

  // Devient Membre (bouton ✅ du bot Bienvenue) -> reçoit son rôle de niveau (Niveau 0 pour un nouveau).
  client.on("guildMemberUpdate", async (oldMember, newMember) => {
    try {
      if (!ctx?.verifiedRoleId || newMember.user.bot || oldMember.partial) return;
      if (oldMember.roles.cache.has(ctx.verifiedRoleId) || !newMember.roles.cache.has(ctx.verifiedRoleId)) return;
      await giveCurrentLevelRole(newMember);
    } catch (err) {
      console.error("[niveaux] guildMemberUpdate :", err);
    }
  });

  // Sans rôle Membre configuré : Niveau 0 dès l'arrivée.
  client.on("guildMemberAdd", async (member) => {
    try {
      if (!ctx || ctx.verifiedRoleId || member.user.bot) return;
      await giveCurrentLevelRole(member);
    } catch (err) {
      console.error("[niveaux] guildMemberAdd :", err);
    }
  });

  client.on("messageCreate", async (msg) => {
    try {
      if (!ctx || !msg.guild || msg.author.bot || !msg.member) return;
      if (msg.content.trim().length < MSG_MIN_LENGTH) return;
      const u = userOf(msg.author.id);
      const now = Date.now();
      if (now - u.lastMsgAt < MSG_COOLDOWN_MS) return;
      u.lastMsgAt = now;
      await addXp(msg.member, MSG_XP, (user) => {
        user.msgs++;
      });
    } catch (err) {
      console.error("[niveaux] messageCreate :", err);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      if (!interaction.isButton()) return;

      if (interaction.customId === CLOSE_BUTTON_ID) {
        // Supprime le récap éphémère de celui qui clique.
        await interaction.deferUpdate();
        await interaction.deleteReply();
        return;
      }

      if (interaction.customId !== SUMMARY_BUTTON_ID) return;
      const member = interaction.member;
      if (!member || !ctx) {
        await interaction.reply({ content: "Système de niveaux pas encore prêt, réessaie dans un instant.", flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.reply({
        embeds: [buildSummaryEmbed(member)],
        components: [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(CLOSE_BUTTON_ID).setLabel("Fermer").setEmoji("✖️").setStyle(ButtonStyle.Secondary)
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      console.error("[niveaux] interactionCreate :", err);
    }
  });
}

/** Lecture locale (pas de round-trip Supabase) pour l'annonce d'arrivée par parrainage. */
function getUserSummary(userId) {
  const u = state.users[userId];
  if (!u) return { level: 0, xp: 0, repos: 0 };
  return { level: levelFromXp(u.xp).level, xp: u.xp, repos: u.repos };
}

module.exports = { startLevelsBot, awardRepoPost, awardRankBonus, awardReferral, getUserSummary };
