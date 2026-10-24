"use strict";

require("dotenv").config();

// Filet de sécurité : les bots tournent dans le même process. Sans ça,
// une erreur non rattrapée n'importe où (même dans un seul bot) planterait
// les autres d'un coup — et sur ce plan bot-hosting.net, un crash n'est pas
// redémarré automatiquement. On logue et on continue plutôt que de crasher.
process.on("unhandledRejection", (err) => {
  console.error("[process] Promesse rejetée non rattrapée :", err);
});
process.on("uncaughtException", (err) => {
  console.error("[process] Exception non rattrapée :", err);
});

// Modération, Tickets et Anti-raid partagent tous le même compte Discord
// (même Client, même token MOD_DISCORD_TOKEN) — seul Bienvenue a sa propre
// application. startXBot(modBot) de chacun attache ses propres listeners
// sur modBot.client sans ouvrir de connexion séparée ; le login() final
// n'arrive qu'une fois les trois branchés dessus.
if (process.env.MOD_DISCORD_TOKEN) {
  const modBot = require("./moderation-bot").startModerationBot();
  if (modBot) {
    require("./tickets-bot").startTicketsBot(modBot);
    require("./antiraid-bot").startAntiRaidBot(modBot);
    modBot.client.login(modBot.discordToken);
  }
} else {
  console.log(
    "[modération] MOD_DISCORD_TOKEN absent — modération, tickets et anti-raid (qui en dépendent tous) ne démarrent pas."
  );
}

if (process.env.WELCOME_DISCORD_TOKEN) {
  require("./welcome-bot").startWelcomeBot();
} else {
  console.log("[bienvenue] WELCOME_DISCORD_TOKEN absent — bot de bienvenue non démarré.");
}

// Securiter Bot : application et token propres (comme Bienvenue). Il fait son
// login() lui-même dans startSecuriterBot().
if (process.env.SECURE_DISCORD_TOKEN) {
  require("./securiter-bot").startSecuriterBot();
} else {
  console.log("[sécurité] SECURE_DISCORD_TOKEN absent — Securiter Bot non démarré.");
}
