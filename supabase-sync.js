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

async function upsertLevels(rows) {
  if (!rows.length) return;
  await safely("upsert levels", async () => {
    const { error } = await client.from("levels").upsert(
      rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })),
      { onConflict: "discord_id" }
    );
    if (error) console.error("[supabase] upsert levels :", error.message);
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

module.exports = {
  isEnabled: () => Boolean(client),
  upsertLevels,
  getReferralInviter,
  recordReferralReward,
  listPendingSubmissions,
  markSubmission,
};
