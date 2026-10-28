"use strict";

// Miroir en lecture seule : tout nouveau message posté dans un des salons
// listés par ANNOUNCEMENTS_CHANNEL_IDS est copié vers Supabase pour
// apparaître dans le dashboard du site. Discord reste la source — ce bot
// n'écrit jamais sur Discord, juste une copie best-effort (voir
// supabase-sync.js::insertAnnouncement, qui ne jette jamais).

const supabaseSync = require("./supabase-sync");

const CHANNEL_IDS = new Set(
  (process.env.ANNOUNCEMENTS_CHANNEL_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

function startAnnouncementsBot(modBot) {
  if (!modBot?.client) return;
  if (!CHANNEL_IDS.size) {
    console.log("[annonces] ANNOUNCEMENTS_CHANNEL_IDS absent — miroir des annonces inactif.");
    return;
  }
  if (!supabaseSync.isEnabled()) {
    console.log("[annonces] SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY absents — miroir des annonces inactif.");
    return;
  }
  const client = modBot.client;

  client.on("messageCreate", async (msg) => {
    try {
      if (!msg.guild || !CHANNEL_IDS.has(msg.channelId)) return;
      if (!msg.content?.trim() && !msg.embeds.length) return; // pièce jointe seule, rien à afficher côté site

      await supabaseSync.insertAnnouncement({
        channel_id: msg.channelId,
        channel_name: msg.channel?.name || null,
        message_id: msg.id,
        author_discord_id: msg.author.id,
        author_username: msg.author.username,
        content: msg.content?.trim() || msg.embeds[0]?.description || msg.embeds[0]?.title || "",
        url: msg.url,
        posted_at: msg.createdAt.toISOString(),
      });
    } catch (err) {
      console.error("[annonces] messageCreate :", err);
    }
  });
}

module.exports = { startAnnouncementsBot };
