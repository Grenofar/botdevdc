"use strict";

const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ApplicationCommandOptionType,
  ChannelType,
} = require("discord.js");
const { GeminiClient } = require("./gemini");
const { requireEnv } = require("./env");
const { loadJSON, saveJSON } = require("./store");

const BAN_THRESHOLD = 2;
const STRIKES_FILE = "moderation-strikes.json";
const QUARANTINE_CHANNEL_NAME = "quarantaine";
const TEMP_VOICE_EMPTY_DELETE_DELAY_MS = 15_000;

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
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.7-flash";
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

  /** @type {Map<string, number>} nombre d'avertissements par utilisateur */
  const strikesByUser = new Map(Object.entries(loadJSON(STRIKES_FILE, {})));

  function persistStrikes() {
    saveJSON(STRIKES_FILE, Object.fromEntries(strikesByUser));
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  // Supprime un salon vocal temporaire ~15s après qu'il soit redevenu vide
  // — relit l'état en direct au moment où le délai expire (pas l'état figé
  // au moment de l'appel), pour ne pas supprimer un salon que quelqu'un a
  // rejoint entre-temps.
  function scheduleTempVoiceCleanup(channel) {
    setTimeout(async () => {
      const fresh = await channel.guild.channels.fetch(channel.id).catch(() => null);
      if (!fresh) {
        tempVoiceOwners.delete(channel.id);
        return;
      }
      if (fresh.members.size === 0) {
        tempVoiceOwners.delete(fresh.id);
        await fresh.delete().catch((err) => {
          console.error("[modération] Échec suppression salon vocal temporaire :", err);
        });
      }
    }, TEMP_VOICE_EMPTY_DELETE_DELAY_MS);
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

  client.once("clientReady", async () => {
    console.log(`[modération] Connecté en tant que ${client.user.tag}`);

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

  // Hub "créer un salon vocal" : rejoindre MOD_VOICE_HUB_CHANNEL_ID crée un
  // salon personnel ("🔊 Vocal de <pseudo>") dans la même catégorie et y
  // déplace la personne. Son créateur reçoit, sur CE salon précis et lui
  // seul, les permissions natives Discord Gérer les salons (renommer) et
  // Déplacer des membres (déconnecter/kick) — pas de commande à taper,
  // Discord gère déjà ça nativement une fois la permission posée.
  client.on("voiceStateUpdate", async (oldState, newState) => {
    if (!voiceHubChannelId) return;

    if (newState.channelId === voiceHubChannelId && oldState.channelId !== voiceHubChannelId) {
      const hubChannel = newState.channel;
      const member = newState.member;
      if (!hubChannel || !member) return;

      const created = await hubChannel.guild.channels
        .create({
          name: `🔊 Vocal de ${member.displayName}`.slice(0, 100),
          type: ChannelType.GuildVoice,
          parent: hubChannel.parentId,
          permissionOverwrites: [
            {
              id: member.id,
              allow: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers],
            },
          ],
        })
        .catch((err) => {
          console.error("[modération] Échec création du salon vocal temporaire :", err);
          return null;
        });
      if (!created) return;

      tempVoiceOwners.set(created.id, member.id);
      await member.voice.setChannel(created).catch((err) => {
        console.error("[modération] Échec déplacement vers le salon vocal créé :", err);
      });
      return;
    }

    // Quelqu'un quitte un salon vocal temporaire (ou le serveur vocal
    // entièrement) : si ça le laisse vide, programme sa suppression.
    if (oldState.channelId && oldState.channelId !== newState.channelId && tempVoiceOwners.has(oldState.channelId)) {
      const leftChannel =
        oldState.channel ?? (await oldState.guild.channels.fetch(oldState.channelId).catch(() => null));
      if (leftChannel) scheduleTempVoiceCleanup(leftChannel);
    }
  });

  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;
    if (!message.guild) return;
    if (!message.content.trim()) return;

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

    const outcome = await applyStrike({
      guildId: message.guild.id,
      userId: message.author.id,
      reason: result.reason,
      example: result.example,
    });
    if (!outcome) return;

    if (outcome.banned) {
      await message.channel
        .send(
          `🔨 **${message.author.tag}** a été banni (${outcome.strikes}ᵉ infraction).\n` +
            `Motif : ${result.reason}`
        )
        .catch(() => {});
    } else if (!outcome.dmSent) {
      // MP fermés : on prévient dans le salon à la place, pour que la
      // personne soit quand même informée.
      const warningText =
        `⚠️ Avertissement ${outcome.strikes}/${outcome.threshold} sur **${message.guild.name}**.\n` +
        `Motif : ${result.reason}\n` +
        (result.example ? `Exemple : *${result.example}*\n` : "") +
        `Prochaine infraction = bannissement.`;
      await message.channel
        .send(`${message.author} (MP fermés, avertissement ici) ${warningText}`)
        .catch(() => {});
    }
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (!["ban-liste", "deban", "quarantaine-lever"].includes(interaction.commandName)) return;

    try {
      if (interaction.commandName === "quarantaine-lever") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
          await interaction.reply({
            content: "Il te faut la permission Gérer les rôles pour faire ça.",
            ephemeral: true,
          });
          return;
        }
        if (!quarantineRoleId) {
          await interaction.reply({
            content: "Le rôle quarantaine n'est pas configuré (variable MOD_QUARANTINE_ROLE_ID absente).",
            ephemeral: true,
          });
          return;
        }

        const target = interaction.options.getUser("joueur", true);
        const member = await interaction.guild.members.fetch(target.id).catch(() => null);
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

        await interaction.reply(`✅ Quarantaine levée pour ${target.tag ?? target.username}.`);
        return;
      }

      if (!interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers)) {
        await interaction.reply({
          content: "Il te faut la permission Bannir des membres pour faire ça.",
          ephemeral: true,
        });
        return;
      }

      if (interaction.commandName === "ban-liste") {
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
        return;
      }

      if (interaction.commandName === "deban") {
        const id = interaction.options.getString("id", true).trim();
        await interaction.deferReply({ ephemeral: true });

        const unbannedUser = await interaction.guild.bans
          .remove(id, `Débanni par ${interaction.user.tag ?? interaction.user.username}`)
          .catch(() => null);
        if (!unbannedUser) {
          await interaction.editReply(
            "Échec — vérifie l'ID (copie-le depuis `/ban-liste`), cette personne n'est peut-être pas bannie."
          );
          return;
        }

        // Reset le compteur d'avertissements : sinon la moindre nouvelle
        // infraction re-déclencherait un ban immédiat (seuil déjà atteint).
        strikesByUser.delete(id);
        persistStrikes();

        await interaction.editReply(`✅ ${unbannedUser.tag ?? unbannedUser.username} débanni, compteur d'avertissements réinitialisé.`);
      }
    } catch (err) {
      console.error("[modération] Erreur commande :", err);
      const payload = { content: "Une erreur est survenue.", ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  client.login(discordToken);

  return { applyStrike };
}

module.exports = { startModerationBot };
