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

const { startChatBot } = require("./chat-bot");
const { startModerationBot } = require("./moderation-bot");
const { startTicketsBot } = require("./tickets-bot");
const { startWelcomeBot } = require("./welcome-bot");
const { startAntiRaidBot } = require("./antiraid-bot");

startChatBot();
// Passé à startTicketsBot() pour signaler les abus (tickets IA détournés)
// au même compteur d'avertissements que la modération classique.
const modBot = startModerationBot();
startTicketsBot(modBot);
startWelcomeBot();
startAntiRaidBot();
