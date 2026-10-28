"use strict";

const fs = require("fs");
const path = require("path");
const supabaseSync = require("./supabase-sync");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");

// Ne lève jamais : loadJSON/saveJSON sont appelées de façon synchrone tout
// en haut de chaque startXBot(), hors de tout try/catch (seul requireEnv()
// y est). Si mkdir échouait ici (permissions, disque plein...), l'exception
// remonterait à travers index.js et empêcherait les startXBot() suivants de
// s'exécuter — l'isolation "un bot en panne ne coupe pas les autres" ne
// tiendrait plus. On dégrade donc en mode non-persistant plutôt que de
// planter tout le process.
function ensureDataDir() {
  if (fs.existsSync(DATA_DIR)) return true;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    return true;
  } catch (err) {
    console.error(`[store] Impossible de créer le dossier de données (${DATA_DIR}) :`, err.message);
    return false;
  }
}

/**
 * Charge un fichier JSON dans le dossier de données. Renvoie `fallback` si
 * le fichier n'existe pas encore, est illisible/corrompu, ou si le dossier
 * de données lui-même est inaccessible.
 */
function loadJSON(filename, fallback) {
  if (!ensureDataDir()) return fallback;
  const filePath = path.join(DATA_DIR, filename);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Sauvegarde un objet en JSON, en écriture atomique (fichier temporaire puis
 * renommage) pour ne jamais laisser un fichier à moitié écrit si le process
 * s'arrête pendant la sauvegarde. N'écrit rien (et logue) si le dossier de
 * données ou l'écriture elle-même échoue, plutôt que de faire planter
 * l'appelant.
 */
function saveJSON(filename, data) {
  if (!ensureDataDir()) return;
  const filePath = path.join(DATA_DIR, filename);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.error(`[store] Échec d'écriture de ${filename} :`, err.message);
    return;
  }
  // Fire-and-forget : le fichier local reste la copie rapide que les bots
  // lisent/écrivent en synchrone, Supabase n'est qu'un miroir best-effort
  // (no-op silencieux sans SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY — voir
  // supabase-sync.js). Ne jamais attendre ce miroir ici : ça ferait de
  // chaque saveJSON() un appel réseau, dans un module qui doit rester synchrone.
  supabaseSync.mirrorFile(filename, data).catch(() => {});
}

module.exports = { loadJSON, saveJSON };
