"use strict";

const {
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventEntityType,
} = require("discord.js");
const { requireAny } = require("./env-alias");
const { loadJSON, saveJSON } = require("./store");

const STATE_FILE = "events-state.json";

const CREATE_BUTTON_ID = "events_create";
const CREATE_MODAL_ID = "events_create_modal";
const INPUT_TITLE_ID = "events_input_title";
const INPUT_WHEN_ID = "events_input_when";
const INPUT_DURATION_ID = "events_input_duration";
const INPUT_LOCATION_ID = "events_input_location";
const INPUT_DESCRIPTION_ID = "events_input_description";

const PANEL_TITLE = "📅 Événements";
const DEFAULT_DURATION_MIN = 120;
const MAX_DURATION_MIN = 24 * 60;
const DEFAULT_LOCATION = "Sur le serveur";
const MIN_LEAD_MS = 30 * 1000; // Discord exige un début dans le futur
const WHEN_REGEX = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s+(\d{1,2})[:hH](\d{2})$/;

// Décalage (ms) entre UTC et le fuseau `tz` à l'instant `ts`.
function tzOffsetMs(ts, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ts));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(ts / 1000) * 1000;
}

// Convertit une date/heure "murale" dans le fuseau `tz` en timestamp UTC —
// indépendant du fuseau du serveur d'hébergement (souvent UTC).
function zonedTimeToTimestamp(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ts = guess - tzOffsetMs(guess, tz);
  const corrected = guess - tzOffsetMs(ts, tz); // passage heure d'été/hiver
  if (corrected !== ts) ts = corrected;
  return ts;
}

// Renvoie un timestamp, ou null si le texte n'est pas une date/heure valide.
function parseWhen(text, tz) {
  const m = WHEN_REGEX.exec(text.trim());
  if (!m) return null;
  const [d, mo, y, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null; // ex : 31/02
  return zonedTimeToTimestamp(y, mo, d, h, mi, tz);
}

function buildPanelMessage(announceChannelId) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(PANEL_TITLE)
    .setDescription(
      "Clique sur le bouton, remplis le formulaire : l'événement est créé dans les " +
        `**Événements du serveur** et annoncé dans <#${announceChannelId}>.\n\n` +
        "Date au format `JJ/MM/AAAA HH:MM` (ex : `25/12/2026 20:30`)."
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(CREATE_BUTTON_ID).setLabel("Créer un événement").setEmoji("➕").setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row] };
}

function textInput(id, label, { style = TextInputStyle.Short, required = true, maxLength, placeholder } = {}) {
  const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required);
  if (maxLength) input.setMaxLength(maxLength);
  if (placeholder) input.setPlaceholder(placeholder);
  return new ActionRowBuilder().addComponents(input);
}

// Événements : même compte Discord (même Client) que la modération, comme
// tickets/anti-raid — pas d'application séparée. Aucune commande slash,
// uniquement un bouton + un formulaire (modale).
function startEventsBot(modBot) {
  if (!modBot?.client) {
    console.log("[events] Bot de modération indisponible — bot d'événements désactivé (même compte Discord, pas de token séparé).");
    return;
  }

  let staffChannelId, announceChannelId;
  try {
    // Accepte aussi les variantes avec tirets (EVENT-CHANNEL-ID) et sans "_ID".
    staffChannelId = requireAny("EVENT_STAFF_CHANNEL_ID", "EVENT_STAFF_CHANNEL");
    announceChannelId = requireAny("EVENT_CHANNEL_ID", "EVENT_CHANNEL");
  } catch (err) {
    console.error(`[events] ${err.message} — bot d'événements désactivé.`);
    return;
  }
  const staffRoleId = process.env.TICKETS_STAFF_ROLE_ID || null; // optionnel : autorise aussi le rôle staff
  const timezone = process.env.EVENT_TIMEZONE || "Europe/Paris";

  const client = modBot.client;
  const eventsState = loadJSON(STATE_FILE, { panelMessageId: null });
  function persistState() {
    saveJSON(STATE_FILE, eventsState);
  }

  function canManage(interaction) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageEvents)) return true;
    return Boolean(staffRoleId && interaction.member?.roles.cache.has(staffRoleId));
  }

  async function resolveChannel(id, envName) {
    return (
      client.channels.cache.get(id) ??
      (await client.channels.fetch(id).catch((err) => {
        console.error(`[events] Salon ${envName} (${id}) inaccessible : ${err.message}`);
        return null;
      }))
    );
  }

  async function ensurePanelPosted(channel) {
    const payload = buildPanelMessage(announceChannelId);
    if (eventsState.panelMessageId) {
      const existing = await channel.messages.fetch(eventsState.panelMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload).catch(() => {});
        return;
      }
    }
    const sent = await channel.send(payload).catch((err) => {
      console.error("[events] Impossible de poster le panneau automatiquement :", err);
      return null;
    });
    if (sent) {
      eventsState.panelMessageId = sent.id;
      persistState();
    }
  }

  client.once("clientReady", async () => {
    console.log(`[events] Connecté en tant que ${client.user.tag}`);
    const staffChannel = await resolveChannel(staffChannelId, "EVENT_STAFF_CHANNEL_ID");
    if (staffChannel) await ensurePanelPosted(staffChannel);
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      if (interaction.isButton() && interaction.customId === CREATE_BUTTON_ID) {
        if (!canManage(interaction)) {
          await interaction.reply({ content: "Il te faut la permission Gérer les événements (ou le rôle staff) pour faire ça.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(CREATE_MODAL_ID)
          .setTitle("Créer un événement")
          .addComponents(
            textInput(INPUT_TITLE_ID, "Titre", { maxLength: 100 }),
            textInput(INPUT_WHEN_ID, "Date et heure", { maxLength: 20, placeholder: "JJ/MM/AAAA HH:MM — ex : 25/12/2026 20:30" }),
            textInput(INPUT_DURATION_ID, "Durée en minutes (défaut 120)", { required: false, maxLength: 5, placeholder: "120" }),
            textInput(INPUT_LOCATION_ID, "Lieu (défaut : Sur le serveur)", { required: false, maxLength: 100, placeholder: "Ex : Vocal Général" }),
            textInput(INPUT_DESCRIPTION_ID, "Description", { style: TextInputStyle.Paragraph, required: false, maxLength: 1000 })
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === CREATE_MODAL_ID) {
        if (!canManage(interaction)) {
          await interaction.reply({ content: "Il te faut la permission Gérer les événements (ou le rôle staff) pour faire ça.", ephemeral: true });
          return;
        }
        await interaction.deferReply({ ephemeral: true });

        const title = interaction.fields.getTextInputValue(INPUT_TITLE_ID).trim();
        const whenText = interaction.fields.getTextInputValue(INPUT_WHEN_ID);
        const durationText = interaction.fields.getTextInputValue(INPUT_DURATION_ID).trim();
        const location = interaction.fields.getTextInputValue(INPUT_LOCATION_ID).trim() || DEFAULT_LOCATION;
        const description = interaction.fields.getTextInputValue(INPUT_DESCRIPTION_ID).trim();

        const startTs = parseWhen(whenText, timezone);
        if (startTs === null) {
          await interaction.editReply("❌ Date invalide. Format attendu : `JJ/MM/AAAA HH:MM` (ex : `25/12/2026 20:30`). Refais le formulaire.");
          return;
        }
        if (startTs < Date.now() + MIN_LEAD_MS) {
          await interaction.editReply("❌ Cette date est déjà passée. Choisis un moment dans le futur.");
          return;
        }

        let durationMin = DEFAULT_DURATION_MIN;
        if (durationText) {
          durationMin = Number(durationText);
          if (!Number.isInteger(durationMin) || durationMin < 1 || durationMin > MAX_DURATION_MIN) {
            await interaction.editReply(`❌ Durée invalide : un nombre de minutes entre 1 et ${MAX_DURATION_MIN}.`);
            return;
          }
        }
        const endTs = startTs + durationMin * 60 * 1000;

        const organizer = interaction.user.tag ?? interaction.user.username;
        const event = await interaction.guild.scheduledEvents
          .create({
            name: title,
            scheduledStartTime: new Date(startTs),
            scheduledEndTime: new Date(endTs),
            privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
            entityType: GuildScheduledEventEntityType.External,
            entityMetadata: { location },
            description: description || undefined,
            reason: `Événement créé par ${organizer}`,
          })
          .catch((err) => {
            console.error("[events] Échec création de l'événement du serveur :", err);
            return null;
          });
        if (!event) {
          await interaction.editReply("❌ Impossible de créer l'événement (permission Gérer les événements manquante pour le bot ?). Vérifie les logs.");
          return;
        }

        const unix = Math.floor(startTs / 1000);
        const embed = new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle(`📅 ${title}`)
          .setDescription(
            (description ? `${description}\n\n` : "") + `[Voir dans les événements du serveur](${event.url})`
          )
          .addFields(
            { name: "Quand", value: `<t:${unix}:F>\n(<t:${unix}:R>)`, inline: true },
            { name: "Lieu", value: location, inline: true },
            { name: "Durée", value: `${durationMin} min`, inline: true }
          )
          .setFooter({ text: `Organisé par ${interaction.user.username}` });

        const announceChannel = await resolveChannel(announceChannelId, "EVENT_CHANNEL_ID");
        const announced = announceChannel?.isTextBased()
          ? await announceChannel.send({ embeds: [embed] }).catch((err) => {
              console.error("[events] Échec de l'annonce de l'événement :", err);
              return null;
            })
          : null;

        await interaction.editReply(
          announced
            ? `✅ Événement **${title}** créé et annoncé dans ${announceChannel}.`
            : `⚠️ Événement **${title}** créé dans les événements du serveur, mais l'annonce dans <#${announceChannelId}> a échoué (le bot peut-il y écrire ?).`
        );
        return;
      }
    } catch (err) {
      console.error("[events] Erreur interaction :", err);
      const payload = { content: "Une erreur est survenue.", ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  // Pas de client.login() ici : c'est index.js qui le fait, une fois que tous
  // les modules ont attaché leurs listeners sur ce client partagé.
}

module.exports = { startEventsBot };
