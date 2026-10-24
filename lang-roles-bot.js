"use strict";

// Rôles de langages de programmation — s'attache au Client de moderation-bot.js
// (pas de token ni de connexion séparés), comme tickets/antiraid/levels.
//
// Un panneau est posté dans le salon CHOIX_LANGUE_STAFF avec un bouton
// « Choisir mes langages ». Le clic ouvre des menus déroulants visibles uniquement
// par la personne, pré-cochés avec ses langages actuels. Maximum MAX_LANGS langages
// par personne, tous menus confondus. Les rôles sont créés à la demande (le premier
// qui choisit "Python" crée le rôle "Python") et mémorisés dans data/.

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} = require("discord.js");
const { loadJSON, saveJSON } = require("./store");

const STATE_FILE = "lang-roles-state.json";
const MAX_LANGS = 3;
const OPEN_ID = "langs_open";
const CLEAR_ID = "langs_clear";
const CLOSE_ID = "langs_close";
const MENU_PREFIX = "langs_menu:";

// Discord limite un menu à 25 options et un message à 5 rangées : 4 menus + 1 rangée de boutons.
const GROUPS = [
  {
    placeholder: "🌐 Web & scripts",
    color: 0x3498db,
    langs: [
      "JavaScript", "TypeScript", "HTML/CSS", "PHP", "Python", "Ruby", "Perl", "Lua", "Dart",
      "Elixir", "Erlang", "CoffeeScript", "Bash/Shell", "PowerShell", "SQL", "GraphQL",
      "WebAssembly", "Raku", "Tcl", "Groovy", "Crystal", "Elm", "ReScript", "Haxe", "AutoHotkey",
    ],
  },
  {
    placeholder: "⚙️ Systèmes & applications",
    color: 0xe67e22,
    langs: [
      "C", "C++", "C#", "Java", "Kotlin", "Swift", "Objective-C", "Go", "Rust", "Zig", "Nim", "D",
      "Scala", "Assembly", "Ada", "Fortran", "COBOL", "Pascal/Delphi", "Visual Basic", "F#", "V",
      "Odin", "Vala",
    ],
  },
  {
    placeholder: "🧮 Fonctionnel, science & data",
    color: 0x9b59b6,
    langs: [
      "Haskell", "OCaml", "Clojure", "Common Lisp", "Scheme", "Racket", "Prolog", "Julia", "R",
      "MATLAB", "Wolfram", "Idris", "Agda", "Lean", "Coq", "Smalltalk", "APL", "Forth", "Mercury",
      "Standard ML", "Pony", "J", "Factor",
    ],
  },
  {
    placeholder: "✨ Spécial & autres",
    color: 0x2ecc71,
    langs: [
      "Vibecode", "Solidity", "GDScript", "Luau (Roblox)", "Shaders (GLSL/HLSL)", "Verilog/VHDL",
      "Arduino", "LaTeX", "Scratch", "Regex", "HCL/Terraform", "Cairo", "Move", "Vyper", "ABAP",
      "Apex", "Esolangs (Brainfuck…)", "Pine Script",
    ],
  },
];

const EMOJI = { Vibecode: "🎧" };
const ALL_LANGS = GROUPS.flatMap((g) => g.langs);
const groupOf = (name) => GROUPS.find((g) => g.langs.includes(name));

function buildPanel() {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("💻 Choisis tes langages")
    .setDescription(
      "Indique les langages que tu utilises : tu reçois le rôle correspondant, ce qui aide les autres à savoir " +
        "à qui demander de l'aide.\n\n" +
        `**Maximum ${MAX_LANGS} langages** par personne (tous menus confondus). Tu peux changer quand tu veux.\n` +
        `Plus de ${ALL_LANGS.length} choix, de JavaScript à Haskell… et **Vibecode** 🎧 si tu codes à l'ambiance avec une IA.`
    )
    .addFields(GROUPS.map((g) => ({ name: g.placeholder, value: `${g.langs.length} langages`, inline: true })))
    .setFooter({ text: "Clique sur le bouton : les menus ne sont visibles que par toi." });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(OPEN_ID).setLabel("Choisir mes langages").setEmoji("🧑‍💻").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

function startLangRolesBot(modBot) {
  if (!modBot?.client) return;
  const channelId = process.env.CHOIX_LANGUE_STAFF || process.env.LANG_ROLES_CHANNEL || process.env.LANG_CHANNEL;
  if (!channelId) {
    console.log("[langages] CHOIX_LANGUE_STAFF absent — panneau des rôles de langages non démarré.");
    return;
  }
  const client = modBot.client;

  const state = loadJSON(STATE_FILE, { roles: {}, panelMessageId: null });
  if (!state.roles) state.roles = {};
  const persist = () => saveJSON(STATE_FILE, state);

  // --- Rôles (créés à la demande, un seul par langage même en cas de clics simultanés) ---
  const pending = new Map();
  async function ensureRole(guild, name) {
    const known = state.roles[name] && guild.roles.cache.get(state.roles[name]);
    if (known) return known;
    if (pending.has(name)) return pending.get(name);
    const p = (async () => {
      // Réutilise un rôle existant du même nom plutôt que d'en créer un doublon.
      const existing = guild.roles.cache.find((r) => !r.managed && r.name.toLowerCase() === name.toLowerCase());
      const role =
        existing ??
        (await guild.roles.create({
          name,
          colors: { primaryColor: groupOf(name)?.color ?? 0x95a5a6 },
          reason: "Rôle de langage de programmation",
        }));
      state.roles[name] = role.id;
      persist();
      return role;
    })().finally(() => pending.delete(name));
    pending.set(name, p);
    return p;
  }

  const userLangs = (member) => ALL_LANGS.filter((n) => state.roles[n] && member.roles.cache.has(state.roles[n]));

  // --- Vue personnelle (éphémère) : un menu par catégorie, pré-cochés avec les langages actuels ---
  function buildView(member, note) {
    const mine = new Set(userLangs(member));
    const rows = GROUPS.map((g, gi) =>
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(MENU_PREFIX + gi)
          .setPlaceholder(g.placeholder)
          .setMinValues(0)
          .setMaxValues(Math.min(MAX_LANGS, g.langs.length))
          .addOptions(
            g.langs.map((name) => {
              const opt = new StringSelectMenuOptionBuilder().setLabel(name).setValue(name).setDefault(mine.has(name));
              if (EMOJI[name]) opt.setEmoji(EMOJI[name]);
              return opt;
            })
          )
      )
    );
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(CLEAR_ID).setLabel("Tout retirer").setEmoji("🧹").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(CLOSE_ID).setLabel("Fermer").setEmoji("✖️").setStyle(ButtonStyle.Secondary)
      )
    );
    const list = [...mine].map((n) => `<@&${state.roles[n]}>`).join(" ") || "*aucun pour l'instant*";
    return {
      content:
        `${note ? `${note}\n\n` : ""}**Tes langages (${mine.size}/${MAX_LANGS})** : ${list}\n` +
        `Choisis jusqu'à ${MAX_LANGS} langages dans les menus (un décochage retire le rôle).`,
      components: rows,
    };
  }

  // Applique les changements en UNE seule modification de rôles (pas de lecture périmée entre un ajout et un retrait).
  async function applyChange(member, { add = [], remove = [] }) {
    const ids = new Set(member.roles.cache.keys());
    for (const name of remove) if (state.roles[name]) ids.delete(state.roles[name]);
    for (const name of add) ids.add((await ensureRole(member.guild, name)).id);
    await member.roles.set([...ids], "Langages choisis");
    return member.guild.members.fetch({ user: member.id, force: true });
  }

  // --- Panneau permanent ---
  async function ensurePanel(guild) {
    const channel = await client.channels.fetch(channelId).catch((err) => {
      console.error(`[langages] Salon ${channelId} inaccessible :`, err.message);
      return null;
    });
    if (!channel?.isTextBased()) return;
    const payload = buildPanel();
    if (state.panelMessageId) {
      const existing = await channel.messages.fetch(state.panelMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload).catch((err) => console.error("[langages] Édition du panneau impossible :", err));
        return;
      }
    }
    const sent = await channel.send(payload).catch((err) => {
      console.error("[langages] Envoi du panneau impossible :", err);
      return null;
    });
    if (sent) {
      state.panelMessageId = sent.id;
      persist();
    }
  }

  client.once("clientReady", async () => {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    await ensurePanel(guild);
    console.log("[langages] Panneau des rôles de langages prêt.");
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      if (!interaction.guild) return;

      // Ouvre la vue personnelle
      if (interaction.isButton() && interaction.customId === OPEN_ID) {
        const member = await interaction.guild.members.fetch(interaction.user.id);
        await interaction.reply({ ...buildView(member), flags: MessageFlags.Ephemeral });
        return;
      }

      // Ferme (supprime) la vue personnelle
      if (interaction.isButton() && interaction.customId === CLOSE_ID) {
        await interaction.deferUpdate();
        await interaction.deleteReply();
        return;
      }

      // Retire tous les langages
      if (interaction.isButton() && interaction.customId === CLEAR_ID) {
        await interaction.deferUpdate();
        const member = await interaction.guild.members.fetch(interaction.user.id);
        const fresh = await applyChange(member, { remove: userLangs(member) });
        await interaction.editReply(buildView(fresh, "🧹 Tous tes langages ont été retirés."));
        return;
      }

      // Choix dans un menu
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith(MENU_PREFIX)) {
        const group = GROUPS[Number(interaction.customId.slice(MENU_PREFIX.length))];
        if (!group) return;
        const member = await interaction.guild.members.fetch(interaction.user.id);
        const mine = new Set(userLangs(member));
        const picked = interaction.values.filter((v) => group.langs.includes(v));
        const others = [...mine].filter((n) => !group.langs.includes(n));

        if (others.length + picked.length > MAX_LANGS) {
          await interaction.update(
            buildView(member, `❌ Maximum ${MAX_LANGS} langages : tu en as déjà ${others.length} dans les autres menus. Retire-en un d'abord.`)
          );
          return;
        }
        await interaction.deferUpdate();
        const add = picked.filter((n) => !mine.has(n));
        const remove = group.langs.filter((n) => mine.has(n) && !picked.includes(n));
        const fresh = add.length || remove.length ? await applyChange(member, { add, remove }) : member;
        await interaction.editReply(buildView(fresh));
      }
    } catch (err) {
      console.error("[langages] Erreur interaction :", err);
      const payload = { content: "Une erreur est survenue (vérifie que le rôle du bot est au-dessus des rôles de langages).", flags: MessageFlags.Ephemeral };
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
  });
}

module.exports = { startLangRolesBot };
