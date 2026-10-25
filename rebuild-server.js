"use strict";

// ============================================================================
// RECONSTRUCTION AUTOMATIQUE DU SERVEUR — à lancer UNE fois (relançable sans risque).
//
// Ce que ça fait :
//   1. Crée les rôles : Staff, Dev, Membre, Quarantaine, Ticket user (s'ils n'existent pas).
//   2. Repère tes catégories/salons existants par leur nom (emojis et séparateurs ignorés),
//      crée seulement ceux dont les bots ont besoin et qui manquent.
//   3. Applique les permissions :
//        - avant le rôle Membre : on ne voit QUE « entrée » et « statistiques » (lecture seule)
//        - INFORMATIONS : Membre voit l'historique + réagit, rien d'autre (ni message, ni fil)
//        - GÉNÉRAL / ENTRAIDE / vocaux : Membre écrit, crée des fils, parle
//        - SUPPORT & TICKETS : Membre voit les panneaux (boutons) et peut écrire dans ses fils de ticket
//        - STAFF (+ mod-panel + sécurité) : Staff uniquement
//   4. Affiche et enregistre TOUS les IDs à coller dans les variables d'environnement.
//
// Aucune variable d'environnement n'est lue ici, à part MOD_DISCORD_TOKEN (dans index.js).
// ============================================================================

const fs = require("fs");
const path = require("path");
const { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits: P } = require("discord.js");

const REASON = "Reconstruction automatique du serveur";

// --- Utilitaires ------------------------------------------------------------
// "📢・annonces" -> "annonces" ; "──── 【 💡 ・ENTRAIDE & DEV 】 ────" -> "entraide-dev"
const norm = (s) =>
  String(s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");

// --- Rôles ------------------------------------------------------------------
const ROLES = {
  staff: {
    name: "Staff",
    color: 0xe74c3c,
    hoist: true,
    mentionable: true, // obligatoire pour que les pings staff fonctionnent
    env: ["TICKETS_STAFF_ROLE_ID", "ANTIRAID_STAFF_ROLE_ID"],
    perms: [P.ManageMessages, P.ManageThreads, P.ModerateMembers, P.ManageEvents, P.MuteMembers, P.MoveMembers, P.ViewAuditLog],
  },
  dev: { name: "Dev", color: 0x2ecc71, hoist: true, env: ["DEV_ROLE"] },
  membre: { name: "Membre", color: 0x3498db, env: ["WELCOME_VERIFIED_ROLE_ID"] },
  quarantaine: { name: "Quarantaine", color: 0x95a5a6, env: ["MOD_QUARANTINE_ROLE_ID"] },
  ticketUser: { name: "Ticket user", color: 0xf1c40f, env: ["TICKETS_USER_ROLE_ID"] }, // nom exact attendu par tickets-bot.js
};

// --- Catégories -------------------------------------------------------------
// match = morceaux de nom (normalisé) pour retrouver ta catégorie existante.
const CATEGORIES = {
  entree: { match: ["entree", "accueil"], name: "──── 【 🚪 ・ENTRÉE 】 ────", profile: "entree", top: true },
  stats: { match: ["statistiques"], name: "📊 ・STATISTIQUES", profile: "stats", env: "ANTIRAID_STATS_CATEGORY_ID" },
  info: { match: ["informations"], name: "──── 【 📢 ・INFORMATIONS 】 ────", profile: "readonly" },
  general: { match: ["general"], name: "──── 【 🏠 ・GÉNÉRAL 】 ────", profile: "members" },
  entraide: { match: ["entraide"], name: "──── 【 💡 ・ENTRAIDE & DEV 】 ────", profile: "members" },
  vocaux: { match: ["salons-vocaux", "vocaux"], name: "🔊 Salons vocaux", profile: "members" },
  support: { match: ["support"], name: "──── 【 🎫 ・SUPPORT & TICKETS 】 ────", profile: "tickets" },
  staff: { match: ["staff"], name: "──── 【 ⚙️ ・STAFF 】 ────", profile: "staff" },
  rdv: { match: ["rendez-vous", "rdv"], name: "──── 【 🔒 ・RENDEZ-VOUS 】 ────", profile: "staff", env: "TICKETS_CATEGORY_ID" },
};

// --- Salons -----------------------------------------------------------------
// match = noms exacts (normalisés) acceptés pour retrouver ton salon existant.
// cat = catégorie où le créer s'il manque. profile = permissions spéciales (prime sur la catégorie).
const CHANNELS = [
  { env: "WELCOME_CHANNEL_ID", cat: "entree", name: "📜・règles", match: ["regles", "reglement", "verification", "accueil"] },
  { env: "WELCOME_ARRIVAL_CHANNEL_ID", cat: "entree", name: "👋・arrivées", match: ["arrivees", "arrivee", "nouveaux-membres", "bienvenue"] },

  { env: "EVENT-CHANNEL-ID", cat: "info", name: "📅・événements", match: ["evenements"] },
  { env: "LEVEL_CHANNEL", cat: "info", name: "📈・niveaux", match: ["niveaux"] },
  { env: "REPO_FLEX_CHANNEL", cat: "info", name: "💫・best-repositories", match: ["best-repositories"] },
  { env: "REPO_STORE", cat: "info", name: "📦・repo-store", match: ["repo-store"] },
  { env: "CHOIX_LANGUE_STAFF", cat: "info", name: "🧑‍💻・choix-langages", match: ["choix-langages", "choix-langue", "langages"] },

  { env: "MOD_PANEL_CHANNEL_ID", cat: "staff", name: "🛡️・mod-panel", match: ["mod-panel"], profile: "staff" },
  { env: "SECURE_LOG_CHANNEL_ID", cat: "staff", name: "🚨・sécurité", match: ["securite"], profile: "staff" },
  { env: "ANTIRAID_ALERT_CHANNEL_ID", cat: "staff", name: "🚨・alertes-antiraid", match: ["alertes-antiraid"] },
  { env: "EVENT_STAFF_CHANNEL_ID", cat: "staff", name: "⚙️・config-events", match: ["config-events"] },
  { env: "TICKETS_STAFF_CHANNEL_ID", cat: "staff", name: "🎟️・tickets-staff", match: ["tickets-staff"] },

  { env: "TICKETS_PANEL_CHANNEL_ID", cat: "support", name: "🎫・prendre-un-ticket", match: ["prendre-un-ticket", "tickets", "ticket"] },
  { env: "TICKET_DEV_ROLE_GIVER", cat: "support", name: "🧑‍💻・role-dev", match: ["role-dev", "demande-role-dev"] },
  { env: "REPO_FLEX_TICKET", cat: "support", name: "⭐・flex-ton-repo", match: ["flex-ton-repo", "flex-repo"] },
  { env: "REPO_STORE_TICKET", cat: "support", name: "📦・proposer-un-repo", match: ["proposer-un-repo", "proposer-repo"] },

  { env: "MOD_VOICE_HUB_CHANNEL_ID", cat: "vocaux", name: "➕・Crée ton vocal", match: ["cree-ton-vocal", "creer-ton-vocal", "hub"], voice: true },
];

// --- Permissions ------------------------------------------------------------
const WRITE_DENY = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads];
const MEMBER_FULL = [
  P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads,
  P.AddReactions, P.EmbedLinks, P.AttachFiles, P.UseExternalEmojis, P.Connect, P.Speak, P.Stream, P.UseVAD,
];
const STAFF_ALLOW = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.SendMessagesInThreads, P.Connect, P.Speak];

function buildOverwrites(guild, profile, r) {
  const everyone = guild.roles.everyone.id;
  const quarantine = { id: r.quarantaine.id, deny: [P.ViewChannel] };
  const staff = { id: r.staff.id, allow: STAFF_ALLOW };

  switch (profile) {
    case "entree": // visible par tous, lecture seule
      return [{ id: everyone, allow: [P.ViewChannel, P.ReadMessageHistory, P.AddReactions], deny: WRITE_DENY }, staff, quarantine];
    case "stats": // visible par tous, vocaux non rejoignables
      return [{ id: everyone, allow: [P.ViewChannel], deny: [P.Connect] }, staff, quarantine];
    case "readonly": // Membre : voir l'historique + réagir, rien d'autre
      return [
        { id: everyone, deny: [P.ViewChannel] },
        { id: r.membre.id, allow: [P.ViewChannel, P.ReadMessageHistory, P.AddReactions], deny: WRITE_DENY },
        staff,
        quarantine,
      ];
    case "tickets": // panneaux à boutons + écriture dans ses propres fils de ticket
      return [
        { id: everyone, deny: [P.ViewChannel] },
        {
          id: r.membre.id,
          allow: [P.ViewChannel, P.ReadMessageHistory, P.AddReactions, P.SendMessagesInThreads],
          deny: [P.SendMessages, P.CreatePublicThreads, P.CreatePrivateThreads],
        },
        staff,
        quarantine,
      ];
    case "members": // salons normaux
      return [{ id: everyone, deny: [P.ViewChannel] }, { id: r.membre.id, allow: MEMBER_FULL }, staff, quarantine];
    case "staff": // staff uniquement
      return [{ id: everyone, deny: [P.ViewChannel] }, { id: r.membre.id, deny: [P.ViewChannel] }, staff, quarantine];
    default:
      return [];
  }
}

async function applyProfile(guild, channel, profile, roles) {
  try {
    await channel.permissionOverwrites.set(buildOverwrites(guild, profile, roles), REASON);
  } catch (err) {
    console.error(`[rebuild] Permissions impossibles sur #${channel.name} : ${err.message}`);
  }
}

// --- Création / recherche ---------------------------------------------------
async function ensureRole(guild, def) {
  const found = guild.roles.cache.find((r) => !r.managed && r.name.toLowerCase() === def.name.toLowerCase());
  if (found) return found;
  return guild.roles.create({
    name: def.name,
    colors: { primaryColor: def.color },
    hoist: Boolean(def.hoist),
    mentionable: Boolean(def.mentionable),
    permissions: def.perms ?? [],
    reason: REASON,
  });
}

async function ensureCategory(guild, def) {
  const found = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildCategory && def.match.some((m) => norm(c.name).includes(m))
  );
  if (found) return { channel: found, created: false };
  const channel = await guild.channels.create({ name: def.name, type: ChannelType.GuildCategory, reason: REASON });
  if (def.top) await channel.setPosition(0).catch(() => {});
  return { channel, created: true };
}

const TEXTISH = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum];
const VOICEISH = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

async function ensureChannel(guild, def, cats) {
  const wanted = new Set([...def.match, norm(def.name)]);
  const types = def.voice ? VOICEISH : TEXTISH;
  const found = guild.channels.cache.find((c) => types.includes(c.type) && wanted.has(norm(c.name)));
  if (found) return { channel: found, created: false };
  const channel = await guild.channels.create({
    name: def.name,
    type: def.voice ? ChannelType.GuildVoice : ChannelType.GuildText,
    parent: cats[def.cat].id,
    reason: REASON,
  });
  return { channel, created: true };
}

// --- Programme principal ----------------------------------------------------
async function rebuild(client) {
  const guild = client.guilds.cache.first();
  if (!guild) {
    console.error("[rebuild] Le bot n'est dans aucun serveur : invite-le d'abord sur le nouveau serveur.");
    return;
  }
  console.log(`[rebuild] Serveur : ${guild.name}`);
  await guild.channels.fetch();
  await guild.roles.fetch();

  const env = {};
  const roles = {};
  const cats = {};

  // 1. Rôles
  for (const [key, def] of Object.entries(ROLES)) {
    roles[key] = await ensureRole(guild, def);
    for (const name of def.env) env[name] = roles[key].id;
    console.log(`[rebuild] Rôle ${def.name} : OK`);
  }

  // 2. Catégories
  for (const [key, def] of Object.entries(CATEGORIES)) {
    const { channel, created } = await ensureCategory(guild, def);
    cats[key] = channel;
    if (def.env) env[def.env] = channel.id;
    console.log(`[rebuild] Catégorie ${channel.name} : ${created ? "créée" : "trouvée"}`);
  }

  // 3. Salons
  const chans = [];
  for (const def of CHANNELS) {
    const { channel, created } = await ensureChannel(guild, def, cats);
    env[def.env] = channel.id;
    chans.push({ def, channel });
    console.log(`[rebuild] Salon ${channel.name} : ${created ? "créé" : "trouvé"}`);
  }

  // 4. Permissions : d'abord chaque catégorie + tous ses salons, puis les cas particuliers
  await guild.channels.fetch();
  for (const [key, def] of Object.entries(CATEGORIES)) {
    const cat = cats[key];
    await applyProfile(guild, cat, def.profile, roles);
    for (const child of guild.channels.cache.filter((c) => c.parentId === cat.id).values()) {
      await applyProfile(guild, child, def.profile, roles);
    }
  }
  for (const { def, channel } of chans) {
    if (def.profile) await applyProfile(guild, channel, def.profile, roles);
  }
  console.log("[rebuild] Permissions appliquées.");

  // 5. Bots présents sur le serveur (liste blanche anti-raid / sécurité)
  try {
    const members = await guild.members.fetch();
    const ids = members.filter((m) => m.user.bot).map((m) => m.id).join(",");
    env.ANTIRAID_ALLOWED_BOT_IDS = ids;
    env.SECURE_ALLOWED_BOT_IDS = ids;
  } catch (err) {
    console.warn(`[rebuild] Liste des bots impossible (Server Members Intent ?) : ${err.message}`);
  }

  // 6. Sortie brute
  const text = Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n");
  console.log("\n========== VARIABLES D'ENVIRONNEMENT ==========\n" + text + "\n===============================================\n");
  try {
    fs.writeFileSync(path.join(__dirname, "rebuild-output.env"), text + "\n", "utf8");
    console.log("[rebuild] Copie enregistrée dans rebuild-output.env");
  } catch (err) {
    console.warn("[rebuild] Écriture de rebuild-output.env impossible :", err.message);
  }

  // Copie dans #bot-admin (staff uniquement) si le salon existe
  const adminChannel = guild.channels.cache.find((c) => c.type === ChannelType.GuildText && norm(c.name) === "bot-admin");
  if (adminChannel) {
    const chunks = [];
    let cur = "";
    for (const line of text.split("\n")) {
      if ((cur + line + "\n").length > 1800) { chunks.push(cur); cur = ""; }
      cur += line + "\n";
    }
    if (cur) chunks.push(cur);
    await adminChannel.send("**Variables d'environnement générées :**").catch(() => {});
    for (const c of chunks) await adminChannel.send("```\n" + c + "```").catch(() => {});
  }

  console.log("[rebuild] Terminé. Copie les variables dans l'hébergeur, remets l'index.js d'origine, puis redémarre.");
}

function run() {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
  client.once("clientReady", async () => {
    console.log(`[rebuild] Connecté en tant que ${client.user.tag}`);
    try {
      await rebuild(client);
    } catch (err) {
      console.error("[rebuild] Erreur :", err);
    } finally {
      await client.destroy();
    }
  });
  client.login(process.env.MOD_DISCORD_TOKEN);
}

module.exports = { run };
