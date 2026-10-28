"use strict";

// Pont facultatif vers Supabase, utilisé UNIQUEMENT par les bots dont les
// données sont aussi affichées sur le site (niveaux, parrainage). Tout le
// reste (modération, tickets, antiraid...) continue sur data/*.json seul.
//
// Comme store.js : ne jette jamais. Sans SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY,
// toutes les fonctions ci-dessous deviennent des no-op silencieux — le bot
// fonctionne exactement comme avant, juste sans miroir côté site.

let client = null;
if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
  try {
    const { createClient } = require("@supabase/supabase-js");
    client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  } catch (err) {
    console.error("[supabase] Initialisation impossible :", err);
  }
} else {
  console.log("[supabase] SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY absents — site non synchronisé.");
}

// Enveloppe chaque appel réseau : une panne Supabase (timeout, 500, etc.) ne
// doit jamais remonter jusqu'à un handler d'événement Discord et le planter.
async function safely(label, fn, fallback) {
  if (!client) return fallback;
  try {
    return await fn();
  } catch (err) {
    console.error(`[supabase] ${label} :`, err.message || err);
    return fallback;
  }
}

// Remplacement complet (pas un upsert) : sinon quelqu'un qui a quitté le
// serveur resterait affiché indéfiniment dans l'annuaire du site, puisqu'un
// upsert n'efface jamais une ligne absente du payload — voir levels-bot.js,
// qui ne pousse déjà que les membres actuellement sur le serveur.
async function upsertLevels(rows) {
  await replaceAll(
    "levels",
    rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })),
    "discord_id"
  );
}

/** Dernière invitation déjà créée pour ce parrain, ou null. Évite d'en créer une nouvelle à chaque clic. */
async function getExistingReferralInvite(inviterDiscordId) {
  return safely(
    "lookup referral_invites (existing)",
    async () => {
      const { data, error } = await client
        .from("referral_invites")
        .select("code, invite_url")
        .eq("inviter_discord_id", inviterDiscordId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    null
  );
}

async function recordReferralInvite(code, inviterDiscordId, inviteUrl, channelId) {
  await safely("insert referral_invites", async () => {
    const { error } = await client.from("referral_invites").insert({
      code,
      inviter_discord_id: inviterDiscordId,
      invite_url: inviteUrl,
      channel_id: channelId,
    });
    if (error) throw error;
  });
}

/** Renvoie l'inviterDiscordId si ce code de parrainage existe, sinon null. Ne jette jamais. */
async function getReferralInviter(code) {
  return safely(
    "lookup referral_invites",
    async () => {
      const { data, error } = await client
        .from("referral_invites")
        .select("inviter_discord_id")
        .eq("code", code)
        .maybeSingle();
      if (error) throw error;
      return data?.inviter_discord_id ?? null;
    },
    null
  );
}

/**
 * Enregistre la récompense si (et seulement si) ce nouveau membre n'a encore
 * jamais été récompensé (contrainte UNIQUE sur new_member_discord_id côté DB) —
 * c'est cette contrainte, pas un check applicatif, qui empêche le double paiement.
 * Renvoie true si c'est bien CETTE tentative qui a inséré la ligne.
 */
async function recordReferralReward(inviteCode, newMemberDiscordId, inviterDiscordId, xpAwarded) {
  return safely(
    "insert referral_rewards",
    async () => {
      const { error } = await client.from("referral_rewards").insert({
        invite_code: inviteCode,
        new_member_discord_id: newMemberDiscordId,
        inviter_discord_id: inviterDiscordId,
        xp_awarded: xpAwarded,
      });
      if (error) {
        if (error.code === "23505") return false; // déjà récompensé
        throw error;
      }
      return true;
    },
    false
  );
}

async function listPendingSubmissions(kind) {
  return safely(
    "lookup site_submissions",
    async () => {
      const { data, error } = await client
        .from("site_submissions")
        .select("id, discord_id, repo_url, created_at")
        .eq("kind", kind)
        .eq("status", "pending")
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data || [];
    },
    []
  );
}

async function markSubmission(id, status, result, errorMsg) {
  await safely("update site_submissions", async () => {
    const { error } = await client
      .from("site_submissions")
      .update({ status, result: result ?? null, error: errorMsg ?? null, processed_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  });
}

// --- Passerelle générique "site -> bot" --------------------------------------
// Le site n'appelle plus JAMAIS l'API Discord directement (plus besoin du
// token bot dans Vercel) : il dépose une demande ici, une route Next.js
// l'attend brièvement (quelques secondes), et c'est le bot qui l'exécute via
// listPendingGatewayRequests()/completeGatewayRequest() ci-dessous.
async function listPendingGatewayRequests(type) {
  return safely(
    "lookup bot_gateway_requests",
    async () => {
      const { data, error } = await client
        .from("bot_gateway_requests")
        .select("id, type, payload, created_at")
        .eq("type", type)
        .eq("status", "pending")
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data || [];
    },
    []
  );
}

async function completeGatewayRequest(id, result) {
  await safely("complete bot_gateway_requests", async () => {
    const { error } = await client
      .from("bot_gateway_requests")
      .update({ status: "done", result: result ?? null, processed_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  });
}

async function failGatewayRequest(id, errorMsg) {
  await safely("fail bot_gateway_requests", async () => {
    const { error } = await client
      .from("bot_gateway_requests")
      .update({ status: "error", error: String(errorMsg), processed_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  });
}

/** Met à jour le miroir d'appartenance au serveur (colonne profiles.discord_member). */
async function setDiscordMember(discordId, isMember) {
  await safely("update profiles.discord_member", async () => {
    const { error } = await client
      .from("profiles")
      .update({ discord_member: isMember, updated_at: new Date().toISOString() })
      .eq("discord_id", discordId);
    if (error) throw error;
  });
}

/** Tous les discord_id connus du site (pour la resynchro complète au démarrage). */
async function listAllProfileDiscordIds() {
  return safely(
    "list profiles",
    async () => {
      const { data, error } = await client.from("profiles").select("discord_id");
      if (error) throw error;
      return (data || []).map((r) => r.discord_id);
    },
    []
  );
}

// --- Miroir générique de data/*.json ------------------------------------------
// Appelé par store.js à chaque saveJSON() : les fichiers restent la source
// rapide que les bots lisent/écrivent localement, Supabase n'en reçoit qu'une
// copie best-effort pour que d'autres outils (site, dashboards futurs...)
// puissent lire sans avoir à parler au process du bot.
async function mirrorFile(fileName, data) {
  await safely("mirror bot_data_mirror", async () => {
    const { error } = await client
      .from("bot_data_mirror")
      .upsert({ file_name: fileName, data, updated_at: new Date().toISOString() }, { onConflict: "file_name" });
    if (error) throw error;
  });
}

// --- Giveaways (créés sur le site, postés/gérés par le bot) ------------------
async function listPendingGiveaways() {
  return safely(
    "lookup giveaways (pending)",
    async () => {
      const { data, error } = await client
        .from("giveaways")
        .select("*")
        .eq("status", "pending")
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data || [];
    },
    []
  );
}

async function activateGiveaway(id, messageId) {
  await safely("activate giveaway", async () => {
    const { error } = await client.from("giveaways").update({ status: "active", message_id: messageId }).eq("id", id);
    if (error) throw error;
  });
}

async function cancelGiveaway(id, reason) {
  await safely("cancel giveaway", async () => {
    const { error } = await client.from("giveaways").update({ status: "cancelled", winners: { reason } }).eq("id", id);
    if (error) throw error;
  });
}

/** Giveaways actifs dont l'heure de fin est passée — à tirer au sort. */
async function listDueGiveaways() {
  return safely(
    "lookup giveaways (due)",
    async () => {
      const { data, error } = await client
        .from("giveaways")
        .select("*")
        .eq("status", "active")
        .lte("ends_at", new Date().toISOString());
      if (error) throw error;
      return data || [];
    },
    []
  );
}

/** true si c'est bien CE clic qui a enregistré la participation (pas déjà inscrit). */
async function recordGiveawayEntry(giveawayId, discordId) {
  return safely(
    "insert giveaway_entries",
    async () => {
      const { error } = await client.from("giveaway_entries").insert({ giveaway_id: giveawayId, discord_id: discordId });
      if (error) {
        if (error.code === "23505") return false; // déjà inscrit
        throw error;
      }
      return true;
    },
    false
  );
}

async function listGiveawayEntries(giveawayId) {
  return safely(
    "lookup giveaway_entries",
    async () => {
      const { data, error } = await client.from("giveaway_entries").select("discord_id").eq("giveaway_id", giveawayId);
      if (error) throw error;
      return (data || []).map((r) => r.discord_id);
    },
    []
  );
}

async function finishGiveaway(id, winners) {
  await safely("finish giveaway", async () => {
    const { error } = await client.from("giveaways").update({ status: "ended", winners }).eq("id", id);
    if (error) throw error;
  });
}

// --- Annonces / nouveautés (miroir d'un ou plusieurs salons Discord) ---------
async function insertAnnouncement(row) {
  await safely("insert announcement", async () => {
    const { error } = await client.from("announcements").upsert(row, { onConflict: "message_id" });
    if (error) throw error;
  });
}

// --- Aperçus publics repo-flex / repo-store (landing page) --------------------
// Tables dédiées et structurées (pas bot_data_mirror, qui reste privé et peut
// contenir des données sensibles d'autres bots). Remplacement complet (delete
// puis insert) à chaque persistEntries() des bots concernés — pas un simple
// upsert : sinon un repo supprimé côté bot (voir deleteEntry) resterait
// visible indéfiniment côté site, puisqu'un upsert n'efface jamais une ligne
// absente du payload. `rows` est toujours le tableau COMPLET et à jour.
async function replaceAll(table, rows, pkCol = "key") {
  await safely(`replace ${table}`, async () => {
    const { error: delErr } = await client.from(table).delete().not(pkCol, "is", null);
    if (delErr) throw delErr;
    if (!rows.length) return;
    const { error: insErr } = await client.from(table).insert(rows);
    if (insErr) throw insErr;
  });
}

async function upsertRepoFlexEntries(rows) {
  await replaceAll("repo_flex_entries", rows);
}

async function upsertRepoStoreEntries(rows) {
  await replaceAll("repo_store_entries", rows);
}

/** Pour l'annonce d'arrivée par parrainage (stats du parrain). Ne jette jamais. */
async function countReposByUser(discordId) {
  return safely(
    "count repos by user",
    async () => {
      const [flex, store] = await Promise.all([
        client.from("repo_flex_entries").select("*", { count: "exact", head: true }).eq("discord_id", discordId),
        client.from("repo_store_entries").select("*", { count: "exact", head: true }).eq("discord_id", discordId),
      ]);
      return { flex: flex.count || 0, store: store.count || 0 };
    },
    { flex: 0, store: 0 }
  );
}

// --- Compteur live (page d'accueil) -------------------------------------------
// Une seule ligne (id fixe), réutilise le calcul déjà fait par antiraid-bot.js
// pour ses salons stats — pas de second fetch withPresences.
async function upsertServerStats(memberCount, onlineCount) {
  await safely("upsert server_stats", async () => {
    const { error } = await client
      .from("server_stats")
      .upsert({ id: 1, member_count: memberCount, online_count: onlineCount, updated_at: new Date().toISOString() });
    if (error) throw error;
  });
}

// --- Fil d'activité (page d'accueil / dashboard) -------------------------------
async function logActivity(type, payload) {
  await safely("insert activity_events", async () => {
    const { error } = await client.from("activity_events").insert({ type, payload });
    if (error) throw error;
  });
}

module.exports = {
  isEnabled: () => Boolean(client),
  upsertLevels,
  upsertRepoFlexEntries,
  upsertRepoStoreEntries,
  countReposByUser,
  upsertServerStats,
  logActivity,
  getExistingReferralInvite,
  recordReferralInvite,
  getReferralInviter,
  recordReferralReward,
  listPendingSubmissions,
  markSubmission,
  listPendingGatewayRequests,
  completeGatewayRequest,
  failGatewayRequest,
  setDiscordMember,
  listAllProfileDiscordIds,
  mirrorFile,
  listPendingGiveaways,
  activateGiveaway,
  cancelGiveaway,
  listDueGiveaways,
  recordGiveawayEntry,
  listGiveawayEntries,
  finishGiveaway,
  insertAnnouncement,
};
