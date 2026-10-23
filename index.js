"use strict";

require("dotenv").config();

// Filet de sécurité : les 5 bots tournent dans le même process. Sans ça,
// une erreur non rattrapée n'importe où (même dans un seul bot) planterait
// les 5 d'un coup — et sur ce plan bot-hosting.net, un crash n'est pas
// redémarré automatiquement. On logue et on continue plutôt que de crasher.
process.on("unhandledRejection", (err) => {
  console.error("[process] Promesse rejetée non rattrapée :", err);
});
process.on("uncaughtException", (err) => {
  console.error("[process] Exception non rattrapée :", err);
});

// Ne require() et ne démarre que les bots dont le token est configuré —
// chaque startXBot() le vérifiait déjà lui-même (requireEnv), mais ça
// chargeait quand même le fichier et créait certains objets avant de s'en
// rendre compte. Ici, un bot inactif ne coûte rien du tout (pas de
// require, pas de Client Discord instancié) — ça compte sur l'hébergement
// gratuit (256 Mo RAM / 20% CPU).
let modBot = null;

if (process.env.DISCORD_TOKEN) {
  require("./chat-bot").startChatBot();
} else {
  console.log("[chat] DISCORD_TOKEN absent — bot de chat non démarré.");
}

if (process.env.MOD_DISCORD_TOKEN) {
  // Passé à startTicketsBot() pour signaler les abus (tickets détournés,
  // rendez-vous manqués) au même compteur d'avertissements que la
  // modération classique.
  modBot = require("./moderation-bot").startModerationBot();
} else {
  console.log("[modération] MOD_DISCORD_TOKEN absent — bot de modération non démarré.");
}

if (process.env.TICKETS_DISCORD_TOKEN) {
  require("./tickets-bot").startTicketsBot(modBot);
} else {
  console.log("[tickets] TICKETS_DISCORD_TOKEN absent — bot de tickets non démarré.");
}

if (process.env.WELCOME_DISCORD_TOKEN) {
  require("./welcome-bot").startWelcomeBot();
} else {
  console.log("[bienvenue] WELCOME_DISCORD_TOKEN absent — bot de bienvenue non démarré.");
}

if (process.env.ANTIRAID_DISCORD_TOKEN) {
  require("./antiraid-bot").startAntiRaidBot();
} else {
  console.log("[antiraid] ANTIRAID_DISCORD_TOKEN absent — bot anti-raid non démarré.");
}
