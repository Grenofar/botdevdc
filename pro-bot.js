"use strict";

const { ChannelType, PermissionFlagsBits, EmbedBuilder } = require("discord.js");
const { loadJSON, saveJSON } = require("./store");
const { ensureEntrepriseRole } = require("./entreprise-role");

const STATE_FILE = "pro-state.json";
const CATEGORY_NAME = "💼 EMPLOI & PRO";
const JOBS_CHANNEL_NAME = "💼・recherche-emploi";
const HUB_NAME = "➕ Créer un vocal pro";
const DEV_ROLE_WAIT_MS = 60_000;

function norm(name) {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function buildJobsGuide() {
  return new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle("💼 Recherche d'emploi & offres")
    .setDescription(
      "Ce salon met en relation les devs et les entreprises du serveur. Commence ton message par :\n\n" +
        "**[OFFRE]** — poste, stack, type de contrat (CDI, freelance, stage, alternance), remote ou ville, comment postuler.\n" +
        "**[RECHERCHE]** — ce que tu cherches, ta stack, ton niveau, ton GitHub ou portfolio.\n\n" +
        "🔒 Pas d'infos personnelles en public (téléphone, adresse) : passe en MP une fois le contact établi.\n" +
        "🚫 Les fausses offres, demandes de paiement ou liens douteux sont bannis sans avertissement."
    );
}

function startProBot(modBot) {
  if (!modBot?.client) {
    console.log("[pro] Client de modération absent — espace emploi/pro non démarré.");
    return;
  }
  const { client } = modBot;
  const memberRoleId = process.env.WELCOME_VERIFIED_ROLE_ID || null;
  const state = loadJSON(STATE_FILE, { categoryId: null, jobsChannelId: null, hubId: null, guideMessageId: null });
  const persist = () => saveJSON(STATE_FILE, state);

  async function findOrCreate(guild, key, name, type, parentId) {
    let channel = state[key] && guild.channels.cache.get(state[key]);
    channel ??= guild.channels.cache.find((c) => c.type === type && norm(c.name) === norm(name));
    channel ??= await guild.channels.create({ name, type, parent: parentId ?? undefined });
    if (parentId && channel.parentId !== parentId) await channel.setParent(parentId, { lockPermissions: false });
    if (state[key] !== channel.id) {
      state[key] = channel.id;
      persist();
    }
    return channel;
  }

  async function ensureJobsGuide(channel) {
    const payload = { embeds: [buildJobsGuide()] };
    const existing = state.guideMessageId && (await channel.messages.fetch(state.guideMessageId).catch(() => null));
    if (existing) {
      await existing.edit(payload).catch((err) => console.error("[pro] Mise à jour du guide emploi :", err));
      return;
    }
    const sent = await channel.send(payload).catch((err) => {
      console.error("[pro] Envoi du guide emploi :", err);
      return null;
    });
    if (!sent) return;
    await sent.pin().catch(() => {});
    state.guideMessageId = sent.id;
    persist();
  }

  async function ensureProArea(guild) {
    const devRoleId = process.env.DEV_ROLE || null;
    const entrepriseRoleId = await ensureEntrepriseRole(guild);
    const proRoleIds = [devRoleId, entrepriseRoleId].filter(Boolean);
    const everyone = guild.roles.everyone.id;
    const readers = memberRoleId ? [memberRoleId, ...proRoleIds] : proRoleIds;

    const category = await findOrCreate(guild, "categoryId", CATEGORY_NAME, ChannelType.GuildCategory, null);
    await category.permissionOverwrites.set([
      { id: everyone, deny: [PermissionFlagsBits.ViewChannel] },
      ...readers.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel] })),
    ]);

    const jobs = await findOrCreate(guild, "jobsChannelId", JOBS_CHANNEL_NAME, ChannelType.GuildText, category.id);
    await jobs.permissionOverwrites.set([
      { id: everyone, deny: [PermissionFlagsBits.ViewChannel] },
      ...readers.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] })),
    ]);
    await ensureJobsGuide(jobs);

    const hub = await findOrCreate(guild, "hubId", HUB_NAME, ChannelType.GuildVoice, category.id);
    await hub.permissionOverwrites.set([
      { id: everyone, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
      ...(memberRoleId ? [{ id: memberRoleId, deny: [PermissionFlagsBits.ViewChannel] }] : []),
      ...proRoleIds.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] })),
    ]);
    // Lu à la volée par moderation-bot.js (voiceStateUpdate), comme DEV_ROLE.
    process.env.MOD_VOICE_HUB_PRO_CHANNEL_ID = hub.id;
    console.log("[pro] Espace emploi/pro prêt.");
  }

  client.once("clientReady", async () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    // DEV_ROLE est publié par dev-role-bot.js à son propre démarrage : on lui
    // laisse le temps de l'exposer plutôt que de créer un hub que seules les
    // entreprises verraient.
    const start = Date.now();
    while (!process.env.DEV_ROLE && Date.now() - start < DEV_ROLE_WAIT_MS) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    await ensureProArea(guild).catch((err) => console.error("[pro] Création de l'espace emploi/pro :", err));
  });
}

module.exports = { startProBot };
