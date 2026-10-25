"use strict";

// INDEX TEMPORAIRE — ne lance QUE la reconstruction du serveur (rebuild-server.js).
// moderation-bot.js n'est pas modifié. Après la reconstruction, remets ton index.js
// d'origine (sauvegardé sous le nom index.original.js).

require("dotenv").config();

process.on("unhandledRejection", (err) => console.error("[process] Promesse rejetée :", err));
process.on("uncaughtException", (err) => console.error("[process] Exception :", err));

if (!process.env.MOD_DISCORD_TOKEN) {
  console.log("MOD_DISCORD_TOKEN absent : impossible de lancer la reconstruction.");
} else {
  require("./rebuild-server").run();
}
