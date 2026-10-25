"use strict";

// Salon vocal « détente / AFK » — s'attache au Client de moderation-bot.js (même compte,
// pas de token séparé), comme tickets/levels/etc.
//
// Le bot de modération rejoint le vocal et y diffuse en continu :
//   - une AMBIANCE (bruits de nature, pluie, feu de camp…)   -> dossier audio/ambiance
//   - une MUSIQUE (lofi, piano…)                              -> dossier audio/musique
// Les deux se mélangent. Un panneau avec menus déroulants est posté dans le salon texte
// AFK_MUSIC_CHANNEL_ID : seules les personnes présentes dans le vocal (ou le staff) peuvent changer.
// Quand le vocal est vide, la lecture s'arrête toute seule (économise le CPU), et reprend à l'arrivée de quelqu'un.
//
// Sources audio : des RADIOS EN LIGNE sont intégrées au code (BUILTIN_STREAMS) -> rien à ajouter.
// En option, tu peux AUSSI ajouter tes propres sons :
//   audio/ambiance/*.mp3|ogg|wav|m4a|opus|flac
//   audio/musique/*.mp3|ogg|wav|m4a|opus|flac
//   audio/streams.json (optionnel) : [{ "label": "Ma radio", "url": "https://...", "category": "musique" }]
//
// Variables d'environnement (toutes optionnelles) :
//   AFK_MUSIC_CHANNEL_ID  salon texte du panneau (défaut : 1563954718202658937)
//   AFK_VOICE_CHANNEL_ID  salon vocal à rejoindre (sinon : retrouvé par nom « afk/détente », ou créé)
//   AFK_AUDIO_DIR         dossier audio (défaut : ./audio)

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits: P,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} = require("discord.js");
const { loadJSON, saveJSON } = require("./store");
const { GeminiClient } = require("./gemini");

const STATE_FILE = "afk-radio-state.json";
const LEGACY_PANEL_CHANNEL_ID = "1563954718202658937"; // ancien salon texte du panneau (migration)
const VOICE_CHANNEL_NAME = "😴・AFK détente";
const AUDIO_EXTS = [".mp3", ".ogg", ".wav", ".m4a", ".opus", ".flac", ".webm"];
const MAX_TRACKS_PER_MENU = 24; // 25 options max par menu, dont « Aucun »
const USER_COOLDOWN_MS = 2000;
const MAX_QUICK_FAILURES = 3;

const MENU_AMBIANCE = "afk_pick_amb";
const MENU_MUSIC = "afk_pick_mus";
const BTN_VOL_DOWN = "afk_vol_down";
const BTN_VOL_UP = "afk_vol_up";
const BTN_SHUFFLE = "afk_shuffle";
const BTN_STOP = "afk_stop";
const BTN_REQUEST = "afk_request";
const BTN_SKIP = "afk_skip";
const MODAL_REQUEST = "afk_request_modal";
const INPUT_SONG = "afk_song";
const MAX_QUEUE = 5;
const REQUEST_COOLDOWN_MS = 20_000;
const MAX_REQUEST_SECONDS = 10 * 60;
const APP_NAME = "DevFranceBot";
const AUDIUS_BASE = process.env.AUDIUS_API_BASE || "https://discoveryprovider.audius.co";
// Garde-fou local (en plus de l'IA) : mots clairement inappropriés dans une demande ou un titre.
const BLOCKED = /\b(porn\w*|xxx|sex\w*|nsfw|hentai|onlyfans|nudes?|bite|chatte|salope|pute|enculé\w*|fuck\w*|bitch\w*|nigg\w*|cum|dick|pussy|rape|viol)\b/i;

// Radios en ligne intégrées (SomaFM : stations gratuites, sans pub, sans compte ni clé d'API).
// Aucun fichier à ajouter : ffmpeg lit directement ces URLs. Surchargeable avec AFK_BUILTIN_STREAMS=off.
// Chaque entrée a une URL de secours (serveur alternatif) utilisée si la première échoue.
const somaUrl = (slug) => [`https://ice1.somafm.com/${slug}`, `https://ice2.somafm.com/${slug}`];
const BUILTIN_STREAMS = [
  { label: "Groove Salad (chill / downtempo)", category: "musique", urls: somaUrl("groovesalad-128-mp3") },
  { label: "cliqhop (lofi / glitch chill)", category: "musique", urls: somaUrl("cliqhop-256-mp3") },
  { label: "Fluid (hip-hop instrumental)", category: "musique", urls: somaUrl("fluid-128-mp3") },
  { label: "Lush (voix douces)", category: "musique", urls: somaUrl("lush-128-mp3") },
  { label: "Illinois Street Lounge (lounge)", category: "musique", urls: somaUrl("illstreet-128-mp3") },
  { label: "Secret Agent (spy lounge)", category: "musique", urls: somaUrl("secretagent-128-mp3") },
  { label: "Sonic Universe (jazz)", category: "musique", urls: somaUrl("sonicuniverse-192-mp3") },
  { label: "Indie Pop Rocks", category: "musique", urls: somaUrl("indiepop-128-mp3") },
  { label: "Drone Zone (ambiant calme)", category: "ambiance", urls: somaUrl("dronezone-128-mp3") },
  { label: "Space Station (ambiant spatial)", category: "ambiance", urls: somaUrl("spacestation-128-mp3") },
  { label: "The Dark Zone (ambiant sombre)", category: "ambiance", urls: ["https://ice.somafm.com/darkzone"] },
];

const norm = (s) =>
  String(s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .trim()
    .replace(/\s+/g, "-");

const prettify = (file) =>
  file
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

// Ordre : FFMPEG_PATH (env) > binaire de ffmpeg-static S'IL existe vraiment > ffmpeg du système.
// (npm peut bloquer le script d'installation de ffmpeg-static : le chemin est alors renvoyé mais le fichier est absent.)
let FFMPEG = "ffmpeg";
try {
  const envPath = process.env.FFMPEG_PATH;
  const staticPath = require("ffmpeg-static");
  if (envPath) FFMPEG = envPath;
  else if (staticPath && fs.existsSync(staticPath)) FFMPEG = staticPath;
} catch {
  /* ffmpeg système */
}

// --- Catalogue des sons ---------------------------------------------------------
function scanCatalogue(audioDir) {
  const catalogue = { ambiance: [], musique: [] };
  for (const layer of Object.keys(catalogue)) {
    const dir = path.join(audioDir, layer);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => AUDIO_EXTS.includes(path.extname(f).toLowerCase())).sort();
    } catch {
      /* dossier absent */
    }
    catalogue[layer] = files.map((f) => ({ id: `${layer}/${f}`, label: prettify(f), source: path.join(dir, f), kind: "file" }));
  }
  if (!/^(off|0|false|non)$/i.test(process.env.AFK_BUILTIN_STREAMS || "")) {
    for (const s of BUILTIN_STREAMS) {
      catalogue[s.category].push({ id: `radio/${s.label}`, label: s.label, source: s.urls[0], alt: s.urls.slice(1), kind: "stream" });
    }
  }
  try {
    const list = JSON.parse(fs.readFileSync(path.join(audioDir, "streams.json"), "utf8"));
    for (const s of Array.isArray(list) ? list : []) {
      if (!s?.label || !/^https?:\/\//i.test(String(s.url || ""))) continue;
      const layer = s.category === "ambiance" ? "ambiance" : "musique";
      catalogue[layer].push({ id: `stream/${s.label}`, label: String(s.label).slice(0, 90), source: String(s.url), kind: "stream" });
    }
  } catch {
    /* pas de streams.json */
  }
  for (const layer of Object.keys(catalogue)) {
    if (catalogue[layer].length > MAX_TRACKS_PER_MENU) {
      console.warn(`[afk] ${catalogue[layer].length} sons dans « ${layer} » : seuls les ${MAX_TRACKS_PER_MENU} premiers sont proposés.`);
      catalogue[layer] = catalogue[layer].slice(0, MAX_TRACKS_PER_MENU);
    }
  }
  return catalogue;
}

function inputArgs(track, attempt = 0) {
  const url = attempt > 0 && track.alt?.length ? track.alt[(attempt - 1) % track.alt.length] : track.source;
  return track.kind === "stream"
    ? ["-user_agent", "Mozilla/5.0 (DiscordBot radio)", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", url]
    : ["-stream_loop", "-1", "-i", track.source]; // les fichiers tournent en boucle
}

// Lance ffmpeg : 1 source seule, ou 2 sources mélangées (ambiance en retrait sous la musique).
function spawnAudio(ambiance, music, attempt = 0) {
  const tracks = [ambiance, music].filter(Boolean);
  const args = ["-hide_banner", "-loglevel", "error"];
  for (const t of tracks) args.push(...inputArgs(t, attempt));
  if (tracks.length === 2) {
    args.push(
      "-filter_complex",
      "[0:a]volume=0.5[a];[1:a]volume=1.0[b];[a][b]amix=inputs=2:duration=longest:normalize=0[out]",
      "-map",
      "[out]"
    );
  }
  args.push("-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1");
  return spawn(FFMPEG, args, { stdio: ["ignore", "pipe", "pipe"] });
}

// --- Recherche de chansons (APIs publiques, aucun fichier) -------------------------
async function getJSON(url, headers = {}) {
  const res = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Audius : morceaux COMPLETS, API gratuite (on crédite l'artiste dans le panneau).
async function searchAudius(query) {
  const headers = process.env.AUDIUS_API_KEY ? { Authorization: `Bearer ${process.env.AUDIUS_API_KEY}` } : {};
  const data = await getJSON(`${AUDIUS_BASE}/v1/tracks/search?query=${encodeURIComponent(query)}&limit=6&app_name=${APP_NAME}`, headers);
  return (data?.data ?? [])
    .filter((t) => t?.id && t.is_streamable !== false && !t.is_delete && (!t.duration || t.duration <= MAX_REQUEST_SECONDS))
    .slice(0, 3)
    .map((t) => ({
      title: String(t.title ?? "Sans titre").slice(0, 80),
      artist: String(t.user?.name ?? "Artiste inconnu").slice(0, 60),
      source: `${AUDIUS_BASE}/v1/tracks/${t.id}/stream?app_name=${APP_NAME}`,
      provider: "Audius",
      full: true,
    }));
}

// Deezer : extraits de 30 s seulement (les morceaux complets ne sont pas diffusables par API). Exclut l'« explicit ».
async function searchDeezer(query) {
  const data = await getJSON(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=6`);
  return (data?.data ?? [])
    .filter((t) => t?.preview && !t.explicit_lyrics)
    .slice(0, 3)
    .map((t) => ({
      title: String(t.title ?? "Sans titre").slice(0, 80),
      artist: String(t.artist?.name ?? "Artiste inconnu").slice(0, 60),
      source: t.preview,
      provider: "Deezer",
      full: false,
    }));
}

// --- Bot ---------------------------------------------------------------------------
function startAfkRadioBot(modBot) {
  if (!modBot?.client) {
    console.log("[afk] Bot de modération indisponible — salon détente désactivé.");
    return;
  }

  let voice;
  try {
    voice = require("@discordjs/voice");
  } catch (err) {
    console.error(`[afk] @discordjs/voice introuvable (${err.message}) — salon détente désactivé. Lance « npm install ».`);
    return;
  }
  const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    entersState,
    NoSubscriberBehavior,
    StreamType,
    VoiceConnectionStatus,
    generateDependencyReport,
  } = voice;

  const client = modBot.client;
  // Le panneau est posté dans le chat intégré du salon vocal (sauf si AFK_MUSIC_CHANNEL_ID impose un salon texte).
  const panelChannelOverride = process.env.AFK_MUSIC_CHANNEL_ID || null;
  const geminiKey = process.env.GEMINI_API_KEY || null;
  const gemini = geminiKey ? new GeminiClient(geminiKey, process.env.GEMINI_MODEL || "gemini-3.6-flash") : null;
  const audioDir = process.env.AFK_AUDIO_DIR || path.join(__dirname, "audio");

  const state = loadJSON(STATE_FILE, { panelMessageId: null, ambianceId: null, musicId: null, volume: 0.5 });
  if (typeof state.volume !== "number") state.volume = 0.5;
  const persist = () => saveJSON(STATE_FILE, state);

  let catalogue = { ambiance: [], musique: [] };
  let guild = null;
  let voiceChannelId = null;
  let connection = null;
  let ffmpegProc = null;
  let resource = null;
  let quickFailures = 0;
  let startedAt = 0;
  let restartTimer = null;
  let current = null; // chanson demandée en cours (prioritaire sur la radio de fond)
  const queue = []; // chansons demandées en attente
  const lastUse = new Map();
  const lastRequest = new Map();

  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  player.on("error", (err) => console.error("[afk] Erreur du lecteur :", err.message));
  player.on("stateChange", (o, n) => console.log(`[afk] Lecteur : ${o.status} -> ${n.status}`));

  const findTrack = (layer, id) => (id ? catalogue[layer].find((t) => t.id === id) ?? null : null);

  function humansInChannel() {
    const channel = voiceChannelId ? client.channels.cache.get(voiceChannelId) : null;
    return channel?.members ? channel.members.filter((m) => !m.user.bot).size : 0;
  }

  // --- Lecture -------------------------------------------------------------------
  function stopProcess() {
    clearTimeout(restartTimer);
    if (ffmpegProc) {
      const proc = ffmpegProc;
      ffmpegProc = null;
      proc.removeAllListeners();
      proc.stdout.destroy();
      proc.kill("SIGKILL");
    }
    resource = null;
  }

  function startPlayback() {
    stopProcess();
    const ambiance = findTrack("ambiance", state.ambianceId);
    const music = current ?? findTrack("musique", state.musicId);
    if (!ambiance && !music) {
      player.stop(true);
      return;
    }
    if (humansInChannel() === 0) {
      player.stop(true); // personne n'écoute : on ne consomme rien
      return;
    }

    const proc = spawnAudio(ambiance, music, quickFailures); // après un échec rapide : serveur alternatif
    startedAt = Date.now();
    console.log(`[afk] Lecture : musique « ${music?.label ?? "—"} » / ambiance « ${ambiance?.label ?? "—"} » (ffmpeg : ${FFMPEG})`);
    proc.stdout.once("data", () => console.log("[afk] ffmpeg diffuse bien de l'audio."));
    proc.stderr.on("data", (d) => console.error("[afk] ffmpeg :", String(d).trim().slice(0, 300)));
    proc.on("error", (err) => console.error(`[afk] Impossible de lancer ffmpeg : ${err.message}`));
    proc.on("close", () => {
      if (ffmpegProc !== proc) return;
      ffmpegProc = null;
      if (current) {
        // Chanson demandée terminée (ou illisible) : on passe à la suivante, ou on revient à la radio.
        if (Date.now() - startedAt < 3000) console.warn(`[afk] Morceau « ${current.label} » illisible, on passe au suivant.`);
        advance(true);
        return;
      }
      quickFailures = Date.now() - startedAt < 5000 ? quickFailures + 1 : 0;
      if (quickFailures >= MAX_QUICK_FAILURES) {
        console.error("[afk] ffmpeg s'arrête immédiatement plusieurs fois de suite — lecture abandonnée (fichier/URL invalide ?).");
        return;
      }
      restartTimer = setTimeout(startPlayback, 2000);
    });
    ffmpegProc = proc;

    resource = createAudioResource(proc.stdout, { inputType: StreamType.Raw, inlineVolume: true });
    resource.volume.setVolume(state.volume);
    player.play(resource);
  }

  function advance(refreshPanel) {
    current = queue.shift() ?? null;
    quickFailures = 0;
    startPlayback();
    if (refreshPanel) ensurePanel().catch(() => {});
  }

  // Cherche une chanson : l'IA valide la demande puis chaque résultat (fail-closed : doute = refus).
  async function findSong(query) {
    if (BLOCKED.test(query)) return { error: "🚫 Cette demande n'est pas acceptée ici (salon tout public)." };
    const vet = await gemini.vetSong(query);
    if (!vet.allowed) return { error: `🚫 ${vet.reason || "Cette demande n'est pas acceptée ici (salon tout public)."}` };
    const search = vet.search || query;
    if (BLOCKED.test(search)) return { error: "🚫 Cette demande n'est pas acceptée ici (salon tout public)." };
    for (const source of [searchAudius, searchDeezer]) {
      let candidates = [];
      try {
        candidates = await source(search);
      } catch (err) {
        console.warn(`[afk] Recherche ${source.name} impossible : ${err.message}`);
      }
      for (const c of candidates) {
        if (BLOCKED.test(`${c.title} ${c.artist}`)) continue;
        const check = await gemini.vetSong(`${c.title} — ${c.artist}`);
        if (!check.allowed) continue;
        return { track: { ...c, id: `req/${c.provider}/${c.title}`, kind: "stream", label: `${c.title} — ${c.artist}` } };
      }
    }
    return { error: "🔎 Aucune chanson tout public trouvée pour cette demande. Essaie avec « artiste + titre »." };
  }

  async function handleRequest(interaction) {
    if (!canControl(interaction)) {
      await interaction.reply({ content: voiceChannelId ? `🎧 Rejoins d'abord le vocal <#${voiceChannelId}> pour demander une chanson.` : "Le salon vocal n'est pas prêt.", ephemeral: true });
      return;
    }
    const now = Date.now();
    if (now - (lastRequest.get(interaction.user.id) ?? 0) < REQUEST_COOLDOWN_MS) {
      await interaction.reply({ content: "⏳ Une demande toutes les 20 secondes, réessaie dans un instant.", ephemeral: true });
      return;
    }
    if (queue.length >= MAX_QUEUE) {
      await interaction.reply({ content: `📭 La file est pleine (${MAX_QUEUE} chansons). Attends qu'une chanson se termine.`, ephemeral: true });
      return;
    }
    lastRequest.set(interaction.user.id, now);
    await interaction.deferReply({ ephemeral: true });
    const query = interaction.fields.getTextInputValue(INPUT_SONG).trim().slice(0, 100);
    if (!query) {
      await interaction.editReply("❌ Écris un nom de chanson.");
      return;
    }
    let result;
    try {
      result = await findSong(query);
    } catch (err) {
      console.error("[afk] Vérification de la demande impossible :", err.message);
      await interaction.editReply("⚠️ Impossible de vérifier la demande pour l'instant (IA indisponible). Réessaie plus tard.");
      return;
    }
    if (result.error) {
      await interaction.editReply(result.error);
      return;
    }
    const track = { ...result.track, requestedBy: interaction.user.username };
    const startsNow = !current;
    if (startsNow) {
      current = track;
      quickFailures = 0;
      startPlayback();
    } else {
      queue.push(track);
    }
    await ensurePanel().catch(() => {});
    await interaction.editReply(
      `🎶 **${track.label}** (${track.provider}${track.full ? "" : ", extrait 30 s"}) ` +
        (startsNow ? "démarre !" : `ajoutée à la file (position ${queue.length}).`)
    );
  }

  // --- Connexion vocale ----------------------------------------------------------
  async function ensureVoiceChannel() {
    const forced = process.env.AFK_VOICE_CHANNEL_ID;
    if (forced) {
      return guild.channels.fetch(forced).catch((err) => {
        console.error(`[afk] Salon vocal AFK_VOICE_CHANNEL_ID (${forced}) inaccessible : ${err.message}`);
        return null;
      });
    }
    await guild.channels.fetch().catch(() => {});
    const existing = guild.channels.cache.find(
      (c) => (c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice) && /afk|detente/.test(norm(c.name))
    );
    if (existing) return existing;

    const parent = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && norm(c.name).includes("vocaux"));
    const everyone = guild.roles.everyone.id;
    const membreId = process.env.WELCOME_VERIFIED_ROLE_ID;
    const staffId = process.env.TICKETS_STAFF_ROLE_ID;
    const quarId = process.env.MOD_QUARANTINE_ROLE_ID;
    const hasRole = (id) => id && guild.roles.cache.has(id);

    // On peut écouter, pas parler : le bot est la seule « voix » du salon.
    const listenOnly = { allow: [P.ViewChannel, P.Connect], deny: [P.Speak, P.Stream, P.UseVAD, P.SendMessages] };
    const overwrites = hasRole(membreId)
      ? [{ id: everyone, deny: [P.ViewChannel] }, { id: membreId, ...listenOnly }]
      : [{ id: everyone, ...listenOnly }];
    if (hasRole(staffId)) overwrites.push({ id: staffId, allow: [P.ViewChannel, P.Connect, P.Speak] });
    if (hasRole(quarId)) overwrites.push({ id: quarId, deny: [P.ViewChannel] });

    return guild.channels
      .create({
        name: VOICE_CHANNEL_NAME,
        type: ChannelType.GuildVoice,
        parent: parent?.id,
        permissionOverwrites: overwrites,
        reason: "Salon vocal détente (ambiances + musique)",
      })
      .catch((err) => {
        console.error("[afk] Création du salon vocal impossible :", err.message);
        return null;
      });
  }

  async function connect() {
    if (!guild) return;
    const channel = await ensureVoiceChannel();
    if (!channel) return;
    voiceChannelId = channel.id;

    if (connection) {
      try {
        connection.destroy();
      } catch {
        /* déjà détruite */
      }
    }
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    const conn = connection;
    conn.subscribe(player);
    conn.on("stateChange", (o, n) => console.log(`[afk] Connexion vocale : ${o.status} -> ${n.status}${n.closeCode ? ` (code ${n.closeCode})` : ""}`));

    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (connection === conn) {
          try {
            conn.destroy();
          } catch {
            /* déjà détruite */
          }
          setTimeout(connect, 5000);
        }
      }
    });

    try {
      await entersState(conn, VoiceConnectionStatus.Ready, 30_000);
      console.log(`[afk] Connecté au vocal « ${channel.name} ».`);
      quickFailures = 0;
      startPlayback();
    } catch (err) {
      console.error(`[afk] Connexion vocale impossible : ${err.message}`);
      console.error(generateDependencyReport());
      try {
        conn.destroy();
      } catch {
        /* déjà détruite */
      }
      setTimeout(connect, 30_000);
    }
  }

  // --- Panneau ---------------------------------------------------------------------
  function trackMenu(customId, placeholder, layer, selectedId, noneLabel) {
    const options = [
      new StringSelectMenuOptionBuilder().setLabel(noneLabel).setValue("none").setEmoji("🔇").setDefault(!selectedId),
      ...catalogue[layer].map((t, i) =>
        new StringSelectMenuOptionBuilder().setLabel(t.label.slice(0, 100)).setValue(String(i)).setDefault(t.id === selectedId)
      ),
    ];
    return new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(options)
    );
  }

  function buildPanel() {
    const ambiance = findTrack("ambiance", state.ambianceId);
    const music = findTrack("musique", state.musicId);
    const embed = new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle("😴 Salon détente")
      .setDescription(
        "Choisis ton ambiance et/ou ta musique : les deux se mélangent." +
          (gemini ? "\n🎤 **Demande une chanson par son nom** : une IA vérifie qu'elle est tout public, puis elle passe après la file." : "") +
          "\nSeules les personnes présentes dans le vocal peuvent changer le son. La lecture s'arrête quand le salon est vide."
      )
      .addFields(
        { name: "🌿 Ambiance", value: ambiance?.label ?? "Aucune", inline: true },
        { name: "🎵 Musique", value: music?.label ?? "Aucune", inline: true },
        { name: "🔊 Volume", value: `${Math.round(state.volume * 100)} %`, inline: true }
      );
    if (current || queue.length) {
      embed.addFields({
        name: "🎤 Chanson demandée",
        value:
          (current ? `**${current.label}**\n*${current.provider}${current.full ? "" : " · extrait 30 s"} · demandée par ${current.requestedBy ?? "?"}*` : "—") +
          (queue.length ? `\n📜 File : ${queue.map((t, i) => `${i + 1}. ${t.label}`).join(" · ").slice(0, 600)}` : ""),
      });
    }
    if (!catalogue.ambiance.length && !catalogue.musique.length) {
      embed.setFooter({ text: "Aucun son disponible (radios intégrées désactivées ?)." });
    }

    const rows = [];
    if (catalogue.ambiance.length) rows.push(trackMenu(MENU_AMBIANCE, "🌿 Choisir une ambiance (nature…)", "ambiance", state.ambianceId, "Aucune ambiance"));
    if (catalogue.musique.length) rows.push(trackMenu(MENU_MUSIC, "🎵 Choisir une musique", "musique", state.musicId, "Aucune musique"));
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(BTN_VOL_DOWN).setEmoji("🔉").setLabel("Moins fort").setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(BTN_VOL_UP).setEmoji("🔊").setLabel("Plus fort").setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(BTN_SHUFFLE).setEmoji("🎲").setLabel("Aléatoire").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(BTN_STOP).setEmoji("⏹️").setLabel("Tout arrêter").setStyle(ButtonStyle.Danger)
      )
    );
    if (gemini) {
      rows.push(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(BTN_REQUEST).setEmoji("🎤").setLabel("Demander une chanson").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(BTN_SKIP).setEmoji("⏭️").setLabel("Passer").setStyle(ButtonStyle.Secondary)
        )
      );
    }
    return { embeds: [embed], components: rows };
  }

  async function ensurePanel() {
    const targetId = panelChannelOverride || voiceChannelId;
    if (!targetId) return;
    const channel = await client.channels.fetch(targetId).catch((err) => {
      console.error(`[afk] Salon du panneau (${targetId}) inaccessible : ${err.message}`);
      return null;
    });
    if (!channel?.isTextBased()) return;
    // Panneau déplacé (ex : de l'ancien salon texte vers le chat du vocal) : on supprime l'ancien message.
    const previousChannelId = state.panelChannelId || LEGACY_PANEL_CHANNEL_ID;
    if (state.panelMessageId && previousChannelId !== targetId) {
      const old = await client.channels.fetch(previousChannelId).catch(() => null);
      const oldMsg = old?.isTextBased() ? await old.messages.fetch(state.panelMessageId).catch(() => null) : null;
      await oldMsg?.delete().catch(() => {});
      state.panelMessageId = null;
    }
    state.panelChannelId = targetId;
    const payload = buildPanel();
    if (state.panelMessageId) {
      const existing = await channel.messages.fetch(state.panelMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload).catch((err) => console.error("[afk] Édition du panneau impossible :", err.message));
        return;
      }
    }
    const sent = await channel.send(payload).catch((err) => {
      console.error("[afk] Envoi du panneau impossible :", err.message);
      return null;
    });
    if (sent) {
      state.panelMessageId = sent.id;
      persist();
    }
  }

  // --- Événements ----------------------------------------------------------------
  client.once("clientReady", async () => {
    guild = client.guilds.cache.first();
    if (!guild) return;
    catalogue = scanCatalogue(audioDir);
    console.log("[afk] Dépendances vocales :\n" + generateDependencyReport());
    console.log(`[afk] ${catalogue.ambiance.length} ambiance(s), ${catalogue.musique.length} musique(s) trouvée(s).`);

    // Sélection sauvegardée introuvable (fichier supprimé…) : on l'oublie ; par défaut, 1re ambiance.
    if (!findTrack("ambiance", state.ambianceId)) state.ambianceId = null;
    if (!findTrack("musique", state.musicId)) state.musicId = null;
    if (!state.ambianceId && !state.musicId) {
      if (catalogue.musique.length) state.musicId = catalogue.musique[0].id;
      else if (catalogue.ambiance.length) state.ambianceId = catalogue.ambiance[0].id;
    }
    persist();

    await connect();
    await ensurePanel();
  });

  // Pause quand le vocal est vide, reprise à l'arrivée de quelqu'un.
  client.on("voiceStateUpdate", (oldState, newState) => {
    if (!voiceChannelId) return;
    if (oldState.channelId !== voiceChannelId && newState.channelId !== voiceChannelId) return;
    if (humansInChannel() === 0) {
      stopProcess();
      player.stop(true);
    } else if (!ffmpegProc) {
      quickFailures = 0;
      startPlayback();
    }
  });

  function canControl(interaction) {
    const member = interaction.member;
    if (!member) return false;
    return member.voice?.channelId === voiceChannelId || member.permissions.has(P.ManageChannels);
  }

  client.on("interactionCreate", async (interaction) => {
    try {
      const id = interaction.customId;
      if (interaction.isModalSubmit() && id === MODAL_REQUEST) {
        await handleRequest(interaction);
        return;
      }
      const isPanelButton = interaction.isButton() && [BTN_VOL_DOWN, BTN_VOL_UP, BTN_SHUFFLE, BTN_STOP, BTN_REQUEST, BTN_SKIP].includes(id);
      const isPanelMenu = interaction.isStringSelectMenu() && (id === MENU_AMBIANCE || id === MENU_MUSIC);
      if (!isPanelButton && !isPanelMenu) return;

      if (!canControl(interaction)) {
        await interaction.reply({
          content: voiceChannelId ? `🎧 Rejoins d'abord le vocal <#${voiceChannelId}> pour changer le son.` : "Le salon vocal n'est pas encore prêt.",
          ephemeral: true,
        });
        return;
      }
      const now = Date.now();
      if (now - (lastUse.get(interaction.user.id) ?? 0) < USER_COOLDOWN_MS) {
        await interaction.reply({ content: "⏳ Doucement, un instant avant le prochain changement.", ephemeral: true });
        return;
      }
      lastUse.set(interaction.user.id, now);

      if (id === BTN_REQUEST) {
        if (!gemini) {
          await interaction.reply({ content: "Les demandes de chansons sont désactivées (clé IA absente).", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(MODAL_REQUEST)
          .setTitle("Demander une chanson")
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId(INPUT_SONG)
                .setLabel("Nom de la chanson (+ artiste)")
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(100)
                .setPlaceholder("Ex : Daft Punk - Instant Crush")
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (isPanelMenu) {
        const layer = id === MENU_AMBIANCE ? "ambiance" : "musique";
        const value = interaction.values[0];
        const track = value === "none" ? null : catalogue[layer][Number(value)] ?? null;
        if (layer === "ambiance") state.ambianceId = track?.id ?? null;
        else state.musicId = track?.id ?? null;
        persist();
        startPlayback();
      } else if (id === BTN_VOL_DOWN || id === BTN_VOL_UP) {
        state.volume = Math.min(1, Math.max(0.05, Math.round((state.volume + (id === BTN_VOL_UP ? 0.1 : -0.1)) * 100) / 100));
        persist();
        resource?.volume?.setVolume(state.volume);
      } else if (id === BTN_SHUFFLE) {
        const pick = (list) => (list.length ? list[Math.floor(Math.random() * list.length)].id : null);
        state.ambianceId = pick(catalogue.ambiance);
        state.musicId = pick(catalogue.musique);
        persist();
        startPlayback();
      } else if (id === BTN_SKIP) {
        if (current) advance(false);
      } else if (id === BTN_STOP) {
        current = null;
        queue.length = 0;
        state.ambianceId = null;
        state.musicId = null;
        persist();
        stopProcess();
        player.stop(true);
      }
      await interaction.update(buildPanel());
    } catch (err) {
      console.error("[afk] Erreur interaction :", err);
      const payload = { content: "Une erreur est survenue.", ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
  });

  // Pas de client.login() ici : c'est index.js qui le fait, une fois tous les modules branchés.
}

module.exports = { startAfkRadioBot };
