"use strict";

// MP unique (jamais répété) invitant à aller voir le site, envoyé la première
// fois que quelqu'un poste sur repo-flex ou repo-store — pas à chaque post.
// Persisté localement (pas besoin de Supabase pour ça, et ça doit marcher
// même sans miroir configuré).

const { loadJSON, saveJSON } = require("./store");

const FILE = "site-dm-sent.json";
const sent = new Set(loadJSON(FILE, []));

const MESSAGE =
  "🔔 Tu viens de poster un repo sur Discord ! Va faire un tour sur **https://devfrance.vercel.app** " +
  "pour suivre ton niveau, voir combien de clics tes repos reçoivent, générer ton lien de parrainage et plus encore 👀";

/** Envoie le MP une seule fois par personne, à vie. Ne jette jamais. */
async function dmAboutSiteOnce(member) {
  if (!member || sent.has(member.id)) return;
  sent.add(member.id);
  saveJSON(FILE, [...sent]);
  await member.send(MESSAGE).catch(() => {}); // MP fermés : tant pis, pas de retry
}

module.exports = { dmAboutSiteOnce };
