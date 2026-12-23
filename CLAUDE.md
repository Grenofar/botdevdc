# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> Ce fichier est la **seule** référence technique à jour. `CLAUDEV2.md` et `infodev.md`
> sont désormais des journaux/historique (cahier des charges, idées, dates) — tout ce qui
> est "comment ça marche aujourd'hui" vit ici, pour éviter que les deux dérivent comme
> avant (CLAUDE.md décrivait 4 bots, CLAUDEV2.md 5, alors que 10 tournent réellement).

## What this is

**Seize bots/modules** Discord qui tournent dans **un seul process Node.js** (`index.js`) pour
un serveur communautaire de développeurs francophones, plus un **site web** (`sitedcdevfr/`,
Next.js sur Vercel + Supabase) qui lit/écrit une partie de ces données. Un seul process pour
les bots est une contrainte d'hébergement (bot-hosting.net free tier = un seul
process/déploiement), pas un choix de design. `index.js` ne `require()` un bot que si son
token/variable principale est réellement défini.

**Une seule application/token Discord couvre tous les modules câblés** : `moderation-bot.js`
ouvre un `Client` (token `MOD_DISCORD_TOKEN`) et QUINZE autres modules s'attachent à ce MÊME
`Client` au lieu d'ouvrir chacun leur propre connexion :
`tickets-bot.js`, `antiraid-bot.js`, `events-bot.js`, `repo-flex-bot.js`, `dev-role-bot.js`,
`repo-store-bot.js`, `levels-bot.js`, `lang-roles-bot.js`, `afk-radio-bot.js`,
`referral-bot.js`, `gateway-bot.js`, `giveaway-bot.js`, `announcements-bot.js`, `pro-bot.js`,
`welcome-bot.js`.
Chacun de ces `startXBot(modBot)` reçoit l'objet que `startModerationBot()` renvoie
(`{ applyStrike, client, discordToken }`, plus les exports propres à `levels-bot.js` —
`awardRepoPost`/`awardRankBonus`/`awardReferral` — importés directement par les modules qui en
ont besoin) et attache ses propres listeners dessus. Ça marche parce qu'`EventEmitter`
porte sans problème plusieurs listeners indépendants par événement, tant que les
`customId`/IDs de salon de chaque module ne se chevauchent pas (préfixes `mod_*` / `tickets_*`
/ `levels_*`, etc.). La seule règle à respecter : `client.login()` ne doit être appelé
qu'une fois TOUS les modules attachés — `startModerationBot()` ne l'appelle donc jamais,
c'est `index.js` qui le fait (`modBot.client.login(modBot.discordToken)`) après avoir
`require()`-é les quinze autres. Si `MOD_DISCORD_TOKEN` est absent, `modBot` est `null` et
aucun des quinze autres ne démarre, même si leurs propres variables sont définies. Parce
qu'ils partagent un `Client`, les intents de `moderation-bot.js` sont l'union de ce dont
TOUS ont besoin : `Guilds`, `GuildMessages`, `MessageContent`, `GuildVoiceStates`,
`GuildMembers`, `GuildPresences` (privilégié, pour l'anti-raid — à activer dans le Developer
Portal de l'application "Modération", pas seulement dans le code).

**`welcome-bot.js`** avait sa propre application/token (`WELCOME_DISCORD_TOKEN`) : il est
désormais rattaché au `Client` partagé comme les autres, cette variable n'est plus lue.

**`securiter-bot.js`** existe dans le repo, documente sa propre application
(`SECURE_DISCORD_TOKEN`) et son propre `Client`, mais **n'est câblé nulle part** :
`index.js` ne le `require()` pas, aucun autre fichier ne le fait, et il n'y a ni second
entry point ni doc de déploiement séparé pour lui. C'est soit du code mort d'un plan
abandonné, soit un bot pensé pour un déploiement bot-hosting.net séparé qui n'a jamais été
créé. **Décision à prendre** : le câbler dans `index.js` (il devra alors tourner
avec son propre token et son propre `.login()`), le supprimer, ou
documenter explicitement un second déploiement. Tant que cette décision n'est pas prise,
toute sa section ci-dessous décrit du code qui existe mais ne tourne pas.

There used to be a `chat-bot.js` sharing this same `Client` too (Gemini-backed chat + DM
support) — removed per product decision (no AI in the general dev-discussion channel).

### Les bots sur le Client partagé

- **`moderation-bot.js`** — `GEMINI_API_KEY` optionnelle ici (comme pour `tickets-bot.js`) :
  sans elle, seule la détection anti-scam/phishing par règles tourne (pas de modération de
  ton). Avec la clé, Gemini classe chaque message ; avertit aux 1er/2e écarts, bannit au
  3e (`BAN_THRESHOLD = 3`). Nécessite `Administrator`. `findDangerousAttachment()` détecte
  les pièces jointes dangereuses (extension, en-tête PE, stub DOS, ZIP piégé) avant même le
  check de contenu vide. Exporte `applyStrike()` pour que tickets-bot (abus IA) alimente le
  même compteur. `/ban-liste` et `/deban <id>` listent/annulent (`/deban` remet aussi le
  compteur à zéro). Les liens phishing (`PHISHING_PATTERNS`, regex) sont vérifiés AVANT
  Gemini et contournent le compteur d'avertissements (pas un "premier faux pas"). Avec
  `MOD_QUARANTINE_ROLE_ID`, la conséquence devient une quarantaine réversible
  (`/quarantaine-lever`) plutôt qu'un ban direct. `doBan()`/`doBanList()`/`doDeban()`/
  `doLiftQuarantine()` sont partagées entre les commandes slash et le panneau optionnel
  (`MOD_PANEL_CHANNEL_ID`), qui re-vérifie `hasPerm()` indépendamment à chaque clic. `doBan()`
  ne passe jamais par `applyStrike()` (décision directe du staff). Avec
  `MOD_VOICE_HUB_CHANNEL_ID`, gère aussi un hub vocal "join-to-create" avec permissions
  propriétaire (`ManageChannels`+`MoveMembers`+`SetVoiceChannelStatus`) et suppression
  immédiate dès que le salon se retrouve vide (pas de délai). `categorySyncedOverwrites()`
  fusionne bit-à-bit les permissions déjà présentes sur la catégorie parente plutôt que de
  les remplacer. Si `GEMINI_API_KEY` est définie, un renommage/statut de salon vocal
  temporaire passe par `gemini.moderateChannelLabel()` — rejeté avec raison plutôt
  qu'appliqué-puis-signalé, mais fail-*open* comme `moderate()`. Le panneau posté dans le
  chat du salon (Renommer/Kick/Ban/Statut/Fermer-Ouvrir, réservés au créateur) est réédité en
  place (`interaction.update()`) à chaque action plutôt que reposté, pour ne pas saturer le
  chat. "Ban" y est un blocage scopé à CE salon (overwrite `Connect:false` ciblé sur l'ID de
  la personne, pas un ban serveur — celui-là reste `PANEL_BAN_ID`/`doBan()`, réservé au
  staff). "Fermer" bascule `Connect` pour `@everyone` sur le salon (nouvelles connexions
  bloquées, ceux déjà dedans restent) tout en gardant `Connect` explicitement autorisé pour
  le créateur ; l'état ouvert/fermé n'est pas stocké à part, il est relu depuis l'overwrite
  `@everyone` à chaque clic (`isTempVoiceLocked()`), ce qui pilote aussi le libellé du
  bouton. Un second hub, **pro**, est lu à la volée dans `process.env.MOD_VOICE_HUB_PRO_CHANNEL_ID`
  (publié par `pro-bot.js`) : les salons qu'il crée ne sont visibles/joignables que par
  `DEV_ROLE` + `ENTREPRISE_ROLE_ID` (Membre masqué, `@everyone` sans Connect), et Fermer/Ouvrir y
  bascule `Connect` sur ces deux rôles au lieu d'`@everyone` — `tempVoiceAccess` (mémoire,
  channelId → cibles) dit sur quoi agir, sinon « Ouvrir » ouvrirait le salon à tout le monde.
  Le créateur reçoit `ViewChannel`+`Connect` explicites dès la création.

- **`tickets-bot.js`** — `GEMINI_API_KEY` optionnelle : sans elle, seul le chemin « sans IA »
  est proposé (`aiEnabled`). Avec elle, triage IA-first : bouton "Prendre un ticket" ouvre un
  `PrivateThread` ; `intakeByThread` (mémoire, non persisté) suit la conversation ;
  `gemini.analyzeTicketIntake(history)` renvoie `done:false` (question suivante postée) ou
  `done:true` (`summary`/`severity` 1-5/`isMisuse`/`needsAdmin`/`preferredMode`). Contrairement
  à `moderate()`, un échec Gemini ici **jette** (ne fail pas open) — le handler l'attrape et
  synthétise `done:true, needsAdmin:true` pour escalader plutôt que laisser la conversation
  bloquée. `isMisuse` → strike + fermeture ; sinon `queueEntries` persistée
  (`data/tickets-queue.json`) + thread archivé. `cooldownByUser`
  (`data/tickets-cooldown.json`) = 1 ticket/personne/3 jours, horodaté à la CRÉATION du
  thread. La file (`TICKETS_STAFF_CHANNEL_ID`) trie par sévérité CROISSANTE (5 en bas —
  demande explicite). Planification 100% par composants chaînés
  (`RDV_PICK_ID`→`RDV_DAY_PREFIX`→`RDV_HOUR_PREFIX`), jamais de commande slash ; les options
  sont calculées à chaque rendu par rapport à `Date.now()`. `checkSchedule()` (toutes les
  minutes, contre la file persistée) crée le salon de RDV en retard et détecte les no-show
  (≥10 min sans signe) ; "montrer sa présence" est détecté immédiatement
  (`voiceStateUpdate`/`messageCreate`), le tick minute ne gère que le timeout.

- **`antiraid-bot.js`** — Détecte les rafales d'arrivées, réagit avec les primitives
  natives Discord (niveau de vérif, pause invites/DM via `setIncidentActions`,
  timeout/kick). `/raid-status`, `/lockdown`, `/unlock`, `/signaler-vocal [raison]` (ouvert à
  tous, signale le salon vocal du CALLEUR à `ANTIRAID_ALERT_CHANNEL_ID` — alternative
  délibérée à la modération de contenu vocal, écartée pour raisons légales/techniques).
  Maintient 2 salons vocaux stats (membres/connectés, bots exclus) via
  `ensureStatsChannels()` — `GuildPresences` nécessaire. Événementiel
  (`guildMemberAdd`/`guildMemberRemove`/`presenceUpdate` filtré aux transitions
  online↔offline), rename immédiat si cooldown ≥6 min écoulé sinon planifié une fois ; pas de
  debounce (lit toujours l'état live). Filet de sécurité toutes les 30 min. Bannit aussi
  instantanément tout bot hors `ANTIRAID_ALLOWED_BOT_IDS` — allowlist fail-*open* (vide =
  protection inactive) pour ne pas se auto-bannir au premier déploiement.

- **`events-bot.js`** — Panneau staff-only (`ManageEvents` ou `TICKETS_STAFF_ROLE_ID`,
  bouton+modale) qui crée un événement planifié Discord + poste une annonce. Parseur
  `JJ/MM/AAAA HH:MM` maison converti en UTC via un décalage de fuseau dérivé d'
  `Intl.DateTimeFormat` (gère le changement d'heure en corrigeant une fois après une
  première estimation), pas de librairie de dates. Aucune persistance des événements créés
  (Discord s'en charge), seul l'ID du message panneau est sauvegardé.

- **`repo-flex-bot.js`** — Classement/showcase self-service : modale (URL GitHub) → preuve
  de propriété (code à coller temporairement dans le "About" GitHub) → Vérifier → Gemini
  note la qualité (0-100) combinée à un score étoiles log-scalé
  (`score = 0.6·starsScore + 0.4·aiScore`). Rejette forks/repos vides/déjà revendiqués.
  1 analyse/personne/24h. Le Top 10 est supprimé+reposté (pas édité) à chaque nouveau flex
  pour rester le dernier message du salon. Récompense l'XP via
  `levels-bot.js`'s `awardRepoPost`/`awardRankBonus` (nouveau repo ou entrée dans le top 3).
  Données : `data/repoflex-entries.json` (array, clé `owner/repo` en minuscules),
  `data/repoflex-cooldown.json`, `data/repoflex-state.json` (IDs de message uniquement).

- **`repo-store-bot.js`** — Annuaire communautaire : même flux de modale, mais SANS preuve
  de propriété (simple soumission, pas un classement personnel) — Gemini fait un
  accept/refuse de contenu + écrit le descriptif (`summary`, jusqu'à 3 `tags`). Poste en
  fil dans un salon Forum (`REPO_STORE_FORUM_ID`, trouve/assortit les tags du forum) ou en
  simple message si la cible n'est pas un forum. UI "Parcourir" (menu déroulant paginé,
  éphémère) pour consulter sans re-requêter GitHub. Limite : 3 analyses/personne/24h
  glissantes. Données : `data/repostore-entries.json` (array — **`tags` de l'IA n'est PAS
  persisté dans l'entrée**, seulement utilisé pour assortir les tags du forum au moment du
  post), `data/repostore-usage.json` (fenêtre glissante 24h), `data/repostore-state.json`.

- **`dev-role-bot.js`** — Attribution du rôle Dev 100% automatisée par IA, zéro staff.
  Bouton → `PrivateThread` avec code aléatoire → code collé dans la **bio GitHub** (preuve
  que le compte est bien le sien), puis lien du profil envoyé dans le fil. Gemini analyse
  alors **tous les repos owned** du compte (`per_page=100`, pas un échantillon) et renvoie
  une note `score` sur 100 plutôt qu'un simple booléen — rôle accordé si `score > 50`
  (`DEV_SCORE_THRESHOLD`). En plus du rôle Dev, un **rôle de palier** suit la note
  (`SCORE_TIERS` : 🥉 Dev Junior 51+, 🥈 Dev Confirmé 65+, 🥇 Dev Senior 80+, 💎 Dev Expert 90+ —
  un seul à la fois, trouvés-ou-créés, IDs dans `devrole-state.json` → `tierRoles`) ; la dernière
  note validée est gardée dans `data/devrole-scores.json` (`userId → {score, login, at}`). Un
  membre déjà Dev mais sans palier (validé avant leur arrivée) peut rouvrir un ticket pour
  l'obtenir ; s'il échoue, il garde son rôle Dev. L'ancienne option "capture d'écran de code" a été retirée
  (plus de vérification par photo/vision). Un refus déclenche un cooldown de 24h ; un
  résultat incertain/IA en panne ("retry") ne consomme rien et laisse le ticket ouvert — à
  l'inverse du pattern "échec = escalade" de `tickets-bot.js`. Un compte GitHub ne peut
  valider qu'un seul compte Discord (`data/devrole-links.json`). Le rôle Dev est
  trouvé-ou-créé puis republié dans `process.env.DEV_ROLE` pour les autres bots (lecture
  tardive via `currentDevRoleId()` dans `levels-bot.js`).

- **`levels-bot.js`** — Système d'XP complet. Sources : messages (`MSG_XP=15`, cooldown
  60s, ≥5 caractères), vocal (`VOICE_XP_PER_MIN=6`, seulement si ≥2 humains non-AFK/non-sourds
  dans le salon), repo posté (`REPO_POST_XP=150`, appelé par repo-flex/repo-store), top 3
  classement repo-flex (`RANKING_BONUS_XP=[500,300,150]`), parrainage
  (`REFERRAL_XP_REWARD`, appelé par `referral-bot.js`). Le rôle `DEV_ROLE` double TOUT l'XP
  gagné. Courbe : `xpToNext(level) = 5·level² + 50·level + 100` (cumulatif, jamais stocké —
  recalculé depuis `xp` total). Un rôle "Niveau N" est créé à la demande et remplace le
  précédent à chaque montée (plafonné visuellement à `LEVEL_MAX_ROLE`, défaut 30). Les
  rôles de niveau sont gated derrière `WELCOME_VERIFIED_ROLE_ID`. `resyncAllRoles()` au
  démarrage corrige les rôles de tout le monde via REST (`guild.members.list`, pas de
  requête gateway). Données : `data/levels.json` — `{ users: { [discordId]:
  {xp,msgs,voiceMin,repos,rankXp,lastMsgAt} }, roles: { [level]: roleId }, infoMessageId }`.
  **Déblocage "Niveau 10+"** : au passage du niveau 10, `grantLevel10Unlock()` donne un rôle
  PERMANENT "🔓 Niveau 10+" (jamais retiré, contrairement aux rôles "Niveau N" — stocké HORS
  de `state.roles` pour ne pas être traité comme un rôle de palier à nettoyer). Ce rôle
  partage l'accès à une catégorie "🔓 NIVEAU 10+" (`ensureLevel10Area`, créée/trouvée par
  nom) avec `DEV_ROLE` et `RECHERCHE_DEV_ROLE_ID` (rôles du règlement "Dev" et "Recherche de
  dev" — accès indépendant du niveau). Une catégorie séparée "🛠️ DEV ONLY"
  (`ensureDevOnlyArea`) est réservée à `DEV_ROLE` et au rôle Entreprise (ni Recherche de dev,
  ni niveau 10+).
  Toutes les 30s (si `dirty`), les niveaux sont aussi poussés vers Supabase (voir "Site" plus
  bas) via `supabase-sync.js` — best-effort, ne bloque jamais le bot.

- **`lang-roles-bot.js`** — Sélecteur de rôles "langage de programmation" self-service
  (~115 langages, 4 menus catégorisés, max 3 rôles/personne au total). Bouton → vue
  éphémère pré-cochée. `pending` Map dédoublonne la création concurrente du même rôle.
  `member.roles.set()` en un seul appel (snapshot complet) plutôt qu'add/remove séquentiel,
  pour éviter les races.

- **`afk-radio-bot.js`** — Salon vocal "chill" alimenté en continu : catalogue scanné sur
  disque (`audio/ambiance/*`, `audio/musique/*`) mixé via deux entrées `ffmpeg` (`amix`) +
  11 radios SomaFM hardcodées (miroirs de repli) + `audio/streams.json` optionnel.
  S'arrête/redémarre automatiquement selon la présence humaine dans le salon. Les demandes
  de morceau (bouton→modale) cherchent sur Audius puis Deezer (extraits 30s, explicite
  exclu), chaque requête/résultat passe par `gemini.vetSong()` + une blocklist regex —
  **fail-*closed*** (invérifiable = refusé), à l'inverse de la philosophie fail-open du
  reste du projet, parce que le salon/panneau est visible par tout le serveur. Contrôles
  (volume/menus/skip/stop) réservés à qui est physiquement dans le salon ou a
  `ManageChannels`. Détection de crash-loop ffmpeg (3 morts en <5s = arrêt des tentatives).

- **`referral-bot.js`** — Parrainage : un lien généré depuis le site est une invitation
  Discord normale créée par le bot sur le salon configuré, enregistrée dans Supabase
  (`referral_invites`, code → inviteur). Comme Discord ne dit jamais explicitement "cette
  personne a utilisé l'invitation X", le bot garde un cache local `code → uses` et le
  compare à chaque arrivée (`guildMemberAdd`) pour repérer lequel a augmenté — le pattern
  standard discord.js pour ce problème (limite connue : deux arrivées quasi simultanées
  peuvent brouiller l'attribution, accepté comme cas limite rare). La récompense n'est
  versée qu'une fois par nouveau membre — pas par un check applicatif mais par la contrainte
  `UNIQUE` sur `referral_rewards.new_member_discord_id` côté Supabase (voir
  `supabase-sync.js`). Auto-parrainage explicitement exclu.

- **`giveaway-bot.js`** — Giveaways créés depuis le site (dashboard, réservé à
  `GIVEAWAY_ADMIN_IDS`), postés/tirés côté Discord. Exception à la règle du miroir : Supabase
  (`giveaways`/`giveaway_entries`) est la SOURCE DE VÉRITÉ (la création vient du site), pas de
  `data/*.json`. Inactif sans Supabase.

- **`announcements-bot.js`** — Miroir en lecture seule : chaque message posté dans
  `ANNOUNCEMENTS_CHANNEL_IDS` est copié vers Supabase pour le dashboard du site. N'écrit jamais
  sur Discord. Inactif sans Supabase ou sans la variable.

- **`pro-bot.js`** — Espace « 💼 EMPLOI & PRO », créé/retrouvé au démarrage (IDs dans
  `data/pro-state.json`, repli par nom) : salon `💼・recherche-emploi` (lisible/écriture pour le
  rôle Membre + Dev + Entreprise, guide `[OFFRE]`/`[RECHERCHE]` épinglé, suivi par ID de
  message) et hub vocal `➕ Créer un vocal pro` (visible/joignable par Dev vérifié + Entreprise
  seulement). Attend jusqu'à 60s que `dev-role-bot.js` publie `DEV_ROLE` avant de poser les
  permissions, puis publie l'ID du hub dans `process.env.MOD_VOICE_HUB_PRO_CHANNEL_ID` pour
  `moderation-bot.js`. Le rôle **Entreprise** vient de `entreprise-role.js`
  (`ensureEntrepriseRole(guild)` : `ENTREPRISE_ROLE_ID`, sinon trouvé par nom, sinon créé — la
  promesse en cours par serveur évite une double création, y compris entre
  `pro-bot.js` et `welcome-bot.js`), qui republie l'ID dans
  `process.env.ENTREPRISE_ROLE_ID`.

- **`gateway-bot.js`** — La passerelle Discord ↔ Supabase pour le site : le site ne parle
  **jamais** directement à l'API Discord (pas de token dans Vercel). Deux sens : (1) push —
  à chaque `guildMemberAdd`/`guildMemberRemove`, et resynchronisé en intégralité au
  démarrage, met à jour `profiles.discord_member` ; le site lit juste cette colonne, jamais
  un appel réseau Discord à chaque page. (2) pull — toutes les 3s, lit les demandes
  `pending` de `bot_gateway_requests` (`type` `check_membership` ou
  `create_referral_invite`) et écrit `result`/`status` ; le site les dépose via
  `lib/gateway.js::requestGateway()` et attend (poll court, quelques secondes) la réponse.
  Inactif (no-op) sans `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`, comme tout ce qui dépend
  de `supabase-sync.js`.

### Accueil (Client partagé lui aussi)

- **`welcome-bot.js`** — Embed de règles (champs structurés, branding serveur) + bouton de
  vérification qui donne un rôle. Un menu de profil propose **Dev / Non-dev / Entreprise**
  (exclusifs, appliqués seulement au clic sur « J'accepte les règles ») ; « Entreprise »
  passe par `entreprise-role.js` plutôt que par `welcome-state.json`. Annonce les arrivées (avatar, `@pseudo`), rate-limité à
  une fois/24h/personne (`data/welcome-announced.json`) pour ne pas spammer un
  leave/rejoin le même jour tout en ré-annonçant un retour après une vraie absence.
  "Rien de visible avant vérification" est une permission Discord posée à la main
  (README.md), pas une logique de ce bot.

### Non câblé actuellement

- **`securiter-bot.js`** — Voir la section dédiée plus haut (code présent, zéro appelant).
  Quatre protections documentées dans le fichier lui-même si tu le réactives : anti-bot
  (quarantaine en neutralisant d'abord le rôle managé du bot intrus, sinon ban), anti-spam
  (flood/doublons/mentions de masse), anti-lookup (IP-loggers + mots de doxxing,
  déobfuscation `[.]`/zero-width/NFKC), IA optionnelle sur signaux faibles
  (`SOFT_SIGNALS`) avec verdict fermé (`none`/`scam_phishing`/`doxxing_lookup`) et circuit
  breaker.

## Shared modules

- `env.js` — `requireEnv(name)` throws (never `process.exit`) so each bot's own try/catch
  can disable just that bot on missing config.
- `env-alias.js` — `envAny()`/`requireAny()` : lit une variable sous plusieurs noms
  candidats, et pour chacun essaie aussi la variante underscore↔tiret (certains panneaux
  d'hébergement mangent les `_` en `-`).
- `gemini.js` — client REST Gemini maison (`fetch`, pas de SDK). `_generateContent()`
  centralise le retry 503/429. `ask()`, `moderate()` (JSON structuré), `analyzeTicketIntake()`
  (jette plutôt que fail-open), `moderateChannelLabel()` (fail-open), `analyzeJoinBurst()`.
- `gemini-models.js` — `generateWithFallback()` : essaie une chaîne de modèles Gemini
  (modèle préféré puis `GEMINI_FALLBACK_MODELS` ou une liste par défaut de 4 modèles
  gratuits), en passant au modèle suivant sur 429/404/5xx/timeout. Utilisé directement par
  `repo-flex-bot.js`/`repo-store-bot.js`/`afk-radio-bot.js` (pas via `gemini.js`).
- `store.js` — `loadJSON`/`saveJSON` contre des fichiers plats dans `data/` (gitignored),
  écriture atomique. **Ne jette jamais** — un échec d'accès à `data/` dégrade en mode non
  persistant (loggé) plutôt que de remonter et interrompre le chargement des bots suivants
  dans `index.js`. Depuis le miroir Supabase (voir ci-dessous), chaque `saveJSON()` réussi
  déclenche aussi en fire-and-forget `supabaseSync.mirrorFile(filename, data)` — le fichier
  local reste la copie rapide que chaque bot lit/écrit en synchrone (c'est tout l'intérêt de
  `data/*.json` : zéro aller-retour réseau sur le chemin chaud), Supabase n'en reçoit qu'une
  copie best-effort dans `bot_data_mirror` (une ligne JSONB par fichier), jamais attendue.
- `supabase-sync.js` — Pont facultatif vers Supabase. Trois usages : (1) miroir dédié/typé —
  `levels-bot.js` (XP/niveaux), `referral-bot.js`/`gateway-bot.js` (parrainage, appartenance
  au serveur) ; (2) miroir générique — `mirrorFile()`, appelé par `store.js` pour TOUS les
  fichiers `data/*.json`, dans `bot_data_mirror` (clé = nom de fichier, valeur = JSON brut,
  pas de schéma dédié) ; (3) passerelle site→bot — `listPendingGatewayRequests()`/
  `completeGatewayRequest()`/`failGatewayRequest()`, consommés par `gateway-bot.js`. Même
  philosophie que `store.js` : sans `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`, toutes ses
  fonctions deviennent des no-op silencieux et les bots tournent exactement comme avant.
  Chaque appel réseau est enveloppé (`safely()`) pour ne jamais remonter une panne Supabase
  dans un handler d'événement Discord.

## Per-bot file pattern

Every `*-bot.js` exports one `startXBot()` (called from `index.js`). Inside:
1. `requireEnv()`/`requireAny()` calls wrapped in try/catch — logs and returns early if
   config is missing.
2. A `discord.js` `Client` with the intents that bot needs — sauf les quinze modules qui
   réutilisent le `Client` de `moderation-bot.js` (voir "What this is"). Seul
   `moderation-bot.js` a un appel `requireEnv()` pour un TOKEN ;
   les quinze autres prennent un paramètre `modBot` et vérifient `modBot?.client`.
3. Bots that register slash commands do it **per-guild**, not globally, via
   `registerCommand()` (catches its own error per command).
4. Un message permanent re-trouvé (panneau, file, classement) est suivi par **ID de
   message persisté**, pas par un re-scan des N derniers messages.
5. Un helper de résolution de salon doit toujours logger l'erreur Discord sous-jacente, pas
   l'avaler avec `.catch(() => null)`.

`index.js` installe aussi des handlers `unhandledRejection`/`uncaughtException`
process-wide — un crash non rattrapé dans un bot ne doit pas tuer les autres (pas de
redémarrage auto sur ce plan d'hébergement).

## Le site (`sitedcdevfr/`) et la base de données unique

Demande produit : le site utilise l'auth Discord via Supabase, affiche le niveau/XP d'un
membre, lui permet de poster sur repo-flex/repo-store, de générer un lien de parrainage, et
vérifie l'âge (conformité RGPD) — tout en restant cohérent avec les données que les bots
Discord gèrent déjà. **Décision retenue** (cf. discussion) : pas de migration totale de
`store.js`/`data/*.json` vers Supabase — trop de risque de régression sur les bots critiques
déjà en prod (modération, tickets, antiraid...). À la place :

- **Les bots Discord restent la source de vérité** pour tout ce qui touche à Discord (XP,
  rôles, invitations). `data/*.json` continue d'exister exactement comme avant pour TOUS les
  bots, y compris `levels-bot.js`.
- **Supabase (projet `sqdnelplpydmqdrjbhtf`, org `grenofar`/grokakala@proton.me, région
  eu-central-1) est la SEULE base que le site touche**, et ne reçoit qu'un miroir de ce qui
  doit être lisible par le site : niveaux/XP (`levels`), parrainage (`referral_invites`,
  `referral_rewards`), profils/âge (`profiles`), et la file d'attente des soumissions
  faites depuis le site (`site_submissions`). Schéma : `sitedcdevfr/supabase/migrations/
  0001_init_dcdevfr_site_schema.sql` — **à appliquer manuellement** (SQL Editor du dashboard
  Supabase, ou `supabase db push`) tant qu'un outil d'exécution de migration n'est pas
  autorisé dans cet environnement.
- **Le bot écrit dans Supabase** (clé `service_role`, jamais exposée au site) :
  `levels-bot.js` pousse un batch de tous les niveaux toutes les 30s si quelque chose a
  changé ; `referral-bot.js` vérifie/enregistre les récompenses de parrainage.
- **Le site lit/écrit dans Supabase** (clé `anon`/publishable, RLS stricte — voir la
  migration) : niveau/XP en lecture publique (classement), le reste scoppé à
  `auth.uid()`.
- **Le site ne parle JAMAIS directement à l'API Discord** — pas de `DISCORD_BOT_TOKEN`
  dans Vercel. `gateway-bot.js` (sur le `Client` partagé) est la seule passerelle, dans
  les deux sens :
  - **push** : à chaque `guildMemberAdd`/`guildMemberRemove`, et resynchronisé en
    intégralité au démarrage (`resyncAllMembership`), le bot met à jour
    `profiles.discord_member` — le site lit juste cette colonne (`dashboard/page.js`),
    jamais un appel réseau vers Discord à chaque chargement de page.
  - **pull** : pour une action ponctuelle (créer une invitation de parrainage, forcer une
    vérification juste après une première connexion), le site dépose une ligne dans
    `bot_gateway_requests` (`type`/`payload`) via `lib/gateway.js` (`requestGateway()`,
    insère puis poll jusqu'à ~6s) et `gateway-bot.js` la traite au tick suivant (toutes les
    3s) en écrivant `result`/`status`. **Pas une vraie passerelle temps réel** — un délai de
    quelques secondes est attendu et acceptable pour ces deux actions, jamais pour une
    lecture de page.
  - Si absent du serveur : lien d'invitation affiché (`NEXT_PUBLIC_DISCORD_INVITE_URL`,
    `https://discord.gg/Q3NmPUxEx2`).
- **Parrainage depuis le site** : `POST /api/referral` dépose une demande
  `create_referral_invite` (payload `{ inviterDiscordId }`) ; `gateway-bot.js` crée la vraie
  invitation Discord (salon `REFERRAL_CHANNEL_ID`, côté bot) et l'enregistre dans
  `referral_invites` (réutilise une invitation existante plutôt que d'en recréer une à
  chaque clic). `referral-bot.js` fait l'attribution XP au moment où quelqu'un rejoint
  réellement via ce lien — voir plus haut.
- **Repo-flex/repo-store depuis le site** : le site écrit une ligne `pending` dans
  `site_submissions` (RLS : chacun ne peut insérer/lire que ses propres lignes). **Pas
  encore implémenté côté bot** : il reste à écrire un petit poller dans
  `repo-flex-bot.js`/`repo-store-bot.js` (ou un module dédié) qui lit
  `supabaseSync.listPendingSubmissions(kind)`, rejoue EXACTEMENT la même vérification
  GitHub/Gemini que le flux Discord natif, poste le résultat dans le salon Discord
  concerné, puis `supabaseSync.markSubmission(id, status, result)`. Tant que ce poller
  n'existe pas, les soumissions faites depuis le site restent en `pending` indéfiniment —
  à construire avant d'annoncer cette fonctionnalité aux membres.
- **Vérification d'âge** : auto-déclarative (date de naissance, `SITE_MIN_AGE` défaut 16),
  pas de KYC — standard pour ce type de site communautaire, voir
  `sitedcdevfr/app/age-gate/`. Un refus supprime la session sans jamais persister la date
  de naissance.

Voir `sitedcdevfr/.env.example` pour les variables côté site, et les sections
"Événements"/"Parrainage"/"Site" de `.env.example` (racine) pour les variables côté bot.

## Commands

No build step, no lint config, no test suite (côté bots — le site a `next build`).

```bash
npm install         # discord.js + dotenv + @supabase/supabase-js
npm start            # runs index.js, starts all configured bots against .env
node --check <file>.js   # syntax-check a single file — the closest thing to linting here
```

### Verifying a bot without connecting it to Discord

Never run `node index.js` with the real `.env` in place just to "check it starts". Use a
scratch environment with fake credentials and grep for `DiscordjsError [TokenInvalid]` :

```bash
env -i PATH="$PATH" MOD_DISCORD_TOKEN=fake GEMINI_API_KEY=fake \
  node -e "const m = require('./moderation-bot.js').startModerationBot(); m.client.login(m.discordToken);" 2>&1 | grep TokenInvalid
```

Tous les modules qui prennent un `modBot` (tickets, antiraid, events, repo-flex,
dev-role, repo-store, levels, lang-roles, afk-radio, referral) n'ont besoin que de
`{ client: <fakeClient> }` — ils n'appellent jamais `.login()` eux-mêmes. `welcome-bot.js`
se teste de la même façon.

Before using any less-common `discord.js` API, grep it in `node_modules/discord.js/src`
first rather than assuming the method name/shape.

## Deployment (bot-hosting.net pour les bots, Vercel pour le site)

- Bots : entry point `index.js`. Premier import : "Replace all files". Tous les suivants :
  "Merge" impérativement (sinon `data/` est effacé à chaque déploiement). Pas de
  redémarrage auto sur crash (free tier), d'où les handlers globaux dans `index.js`.
- Site (`sitedcdevfr/`) : Vercel, build Next.js standard. Variables d'environnement à
  renseigner dans le dashboard Vercel (voir `sitedcdevfr/.env.example`) — `DISCORD_BOT_TOKEN`
  et `SUPABASE_SERVICE_ROLE_KEY` ne doivent JAMAIS être préfixées `NEXT_PUBLIC_` (sinon
  exposées au navigateur).

Full environment variable reference and Discord Developer Portal setup is in README.md.
