# botdevdc

Dix bots Discord en Node.js (discord.js), lancés dans le **même process**
(un seul déploiement bot-hosting.net), pour une communauté de
développeurs francophones, plus un site web compagnon
([`sitedcdevfr/`](sitedcdevfr/), Next.js sur Vercel + Supabase). **Seulement
deux applications Discord** (deux tokens) : le bot **Bienvenue** a la
sienne, et **Modération + huit autres bots tournent tous sur le même
compte Discord** (même `Client`) — chacun s'attache au `Client` créé par
`moderation-bot.js` au lieu d'ouvrir sa propre connexion.

> Cette section couvre la configuration/usage des 4 bots d'origine en
> détail. Pour les bots plus récents (Événements, Repo-Flex, Repo-Store,
> Rôle Dev, Niveaux, Rôles de langage, Radio AFK, Parrainage) et pour le
> site, voir **[CLAUDE.md](CLAUDE.md)** — c'est la référence technique à
> jour pour les dix, et la section "Variables d'environnement" ci-dessous
> liste leurs variables pour que `.env.example` reste la source unique.

- **`moderation-bot.js`** — modère automatiquement tout le serveur. Détection
  anti-scam/phishing par motifs (faux liens Nitro/Discord/Steam) **toujours
  active, même sans `GEMINI_API_KEY`** : si `MOD_QUARANTINE_ROLE_ID` est
  configuré, la personne est mise en **quarantaine** (rôle Membre retiré,
  accès limité à un salon `#quarantaine` pour plaider son cas au staff,
  `/quarantaine-lever` pour annuler) plutôt que bannie directement ; sinon,
  ban immédiat. Ne touche jamais le compteur d'avertissements habituel.
  Si `GEMINI_API_KEY` **est** configurée, chaque message est en plus
  analysé par Gemini, et en cas d'insulte/harcèlement/propos haineux, le
  bot supprime le message et avertit l'auteur (avec un motif et un exemple
  générés par l'IA) ; à la **3ᵉ infraction**, bannissement automatique (1ʳᵉ
  et 2ᵉ = avertissement en MP).
  `/ban <joueur> [raison]` bannit manuellement sans passer par le compteur
  d'avertissements (décision directe du staff, pas une escalade
  automatique). `/ban-liste` affiche les membres actuellement bannis,
  `/deban <id>` en débannit un et réinitialise son compteur
  d'avertissements (permission **Bannir des membres** requise pour les
  trois) ; si `MOD_PANEL_CHANNEL_ID` est configuré, un panneau de boutons
  équivalent (+ menu pour `/quarantaine-lever`) est posté dans un salon
  admin, en plus des commandes slash qui restent disponibles partout. Si
  `MOD_VOICE_HUB_CHANNEL_ID` est configuré, ce même bot gère aussi un salon
  vocal "hub" : le rejoindre crée un salon personnel (`🔊 Vocal de
  <pseudo>`) dans la même catégorie et y déplace la personne — le plus
  récemment créé toujours en bas de la catégorie (comportement par défaut
  de Discord), le plus vieux en haut, et **toutes** les permissions déjà
  définies sur la catégorie (pour n'importe quel rôle — ex: autoriser à
  parler sans push-to-talk) sont recopiées automatiquement sur le salon
  créé, un salon créé avec des permissions explicites ne "sync" plus avec
  sa catégorie côté API. Un
  panneau (Renommer / Kick / Statut du salon) est posté dans le chat de ce
  salon vocal, utilisable uniquement par son créateur — les permissions
  Discord natives correspondantes lui sont aussi accordées sur ce salon
  précis, refusées à `@everyone`. Si `GEMINI_API_KEY` est configurée, le
  nom et le statut choisis sont vérifiés par l'IA avant d'être appliqués
  (refusés si inapproprié) ; sans la clé, ils passent sans vérification.
  Supprimé automatiquement ~15s après être redevenu vide.
- **`tickets-bot.js`** — bouton "Prendre un ticket" qui ouvre un **fil
  privé**, avec avertissement que le ticket est analysé par une IA.
  **1 ticket max tous les 3 jours par personne** (pour ne pas saturer le
  forfait Gemini). L'IA mène l'entretien : elle pose des questions tant
  qu'elle n'a pas assez d'infos (pas de verdict après un seul message sauf
  si déjà complet), puis conclut avec un résumé, une **gravité (1 à 5)**,
  et une décision — **troll/abus** détecté → avertissement via
  `moderation-bot.js` (même compteur que la modération classique) ; **pas
  besoin d'admin** → ticket fermé, rien d'autre ; **besoin d'un admin** →
  ajout à la liste d'attente. Si Gemini est indisponible (erreur ou quota
  dépassé), le ticket est escaladé directement par sécurité plutôt que de
  laisser la personne sans réponse.

  La liste d'attente s'affiche dans `TICKETS_STAFF_CHANNEL_ID`, triée par
  gravité (le plus grave en bas), avec un mini-résumé par ticket. Le staff
  y planifie un rendez-vous **par menus déroulants** (jour, puis heure —
  toujours relatifs à l'instant présent, aucune commande à taper, pensé
  pour être utilisable par n'importe qui en charge de la modération). À
  l'heure prévue, le bot crée un salon **vocal ou texte** (déduit par l'IA
  depuis la conversation) et prévient la personne + le staff — **10
  minutes** pour se présenter, sinon le rendez-vous est annulé et un
  avertissement est appliqué (même système que la modération classique).
- **`welcome-bot.js`** — à l'arrivée d'un nouveau membre, annonce son arrivée
  (avatar, @pseudo) dans un salon dédié en renvoyant vers
  le salon des règles — embed structuré aux couleurs du serveur (icône,
  footer), pas juste un mur de texte. Un bouton d'acceptation y attribue le
  rôle « Membre ». Anti-spam : **au plus une annonce par personne par 24h**
  (mémorisé sur disque) — un leave/rejoin répété dans la journée ne spamme
  pas le salon d'arrivée.
  C'est la base du serveur : avant d'accepter les règles, un nouveau membre
  ne voit rien d'autre que le salon des règles.
- **`antiraid-bot.js`** — partage lui aussi le `Client` du bot modération
  (pas d'application Discord séparée). Détecte les vagues d'arrivées
  suspectes (raid) et réagit en quelques millisecondes avec les outils
  natifs de Discord :
  vérification par téléphone temporaire, invitations + MP coupés
  server-wide, puis kick/timeout automatique des comptes les plus
  suspects selon un score de risque (âge du compte, avatar par défaut,
  pseudos en pattern). Gemini analyse en parallèle (sans ralentir la
  réaction) si la vague de pseudos ressemble à un raid coordonné.
  Commandes `/raid-status`, `/lockdown`, `/unlock` pour le contrôle manuel,
  et `/signaler-vocal` (ouverte à tout le monde, pas juste au staff) pour
  signaler un problème dans le salon vocal où on se trouve — alerte
  immédiate au staff avec la liste de qui est présent, sans transcription
  ni écoute du vocal (juste un humain prévenu qui va voir par lui-même).
  Bannit aussi **instantanément** tout bot qui rejoint le serveur sans
  figurer dans `ANTIRAID_ALLOWED_BOT_IDS` (liste blanche des 2 applications
  Discord du projet — Modération et Bienvenue). Crée aussi une catégorie
  `📊 STATISTIQUES` avec 2 salons vocaux
  non-rejoignables affichant le nombre de membres et de connectés (bots
  exclus des deux comptes) — mis à jour **en temps réel** (le bot est
  informé immédiatement à chaque arrivée/départ/changement de statut en
  ligne par le Gateway Discord, pas de sondage périodique), renommé dès
  que possible dans la limite que Discord impose (2 renommages par salon
  par 10 min max). Nécessite l'intent Presence Intent en plus.

Les bots IA (modération, anti-raid, tickets) partagent le même code
Gemini (`gemini.js`) et la même clé API. Tous les bots partagent la lecture
des variables d'environnement (`env.js`).

**Persistance** : les avertissements de modération, les tickets ouverts et
les arrivées déjà annoncées sont sauvegardés sur disque (`data/*.json` via
`store.js`, écriture atomique) et survivent à un redémarrage du bot.
⚠️ Ça implique un changement important dans la façon de mettre à jour le
bot — voir la section déploiement plus bas.

## Prérequis

- **Seulement 2 applications Discord** pour les 4 bots, créées sur le
  [Discord Developer Portal](https://discord.com/developers/applications) :
  une pour **Bienvenue**, une pour **Modération** — Tickets et Anti-raid
  n'ont pas d'application à eux, ils s'attachent tous les deux au `Client`
  déjà créé par `moderation-bot.js` (pas de connexion ni de token séparés).
- Une clé API Google AI (Gemini) sur [Google AI Studio](https://aistudio.google.com/apikey)
  (partagée par les bots modération, tickets et anti-raid — optionnelle
  pour modération, voir plus bas).

### Configuration de chaque bot dans le Developer Portal

| Application Discord | Intents privilégiés à activer | Permissions à l'invitation |
|---|---|---|
| **Modération** (fait tourner Modération + Tickets + Anti-raid) | Message Content Intent, Server Members Intent, Presence Intent | **Administrator** |
| **Bienvenue** | Server Members Intent | View Channels, Send Messages, Embed Links, Read Message History, Manage Roles |

⚠️ **L'application Modération a `Administrator`, pas une liste de
permissions précises** — volontaire : modération et anti-raid (qui
tournent dessus) doivent voir/agir sur **tous** les salons, y compris les
salons privés (tickets, fils...). `Administrator` fait ignorer à Discord
toutes les restrictions de salon pour ce rôle, et couvre aussi largement
tout ce dont tickets a besoin (Embed Links, Create Private Threads,
Manage Threads, Manage Channels, Manage Roles...) — pas besoin de cocher
une liste détaillée, ni de réinviter cette application quand une
fonctionnalité en ajoute une nouvelle (contrairement à Bienvenue).

Active ses 3 intents privilégiés (Message Content, Server Members,
Presence) dans l'onglet **Bot** de cette application — Presence est
nécessaire pour les salons de statistiques de l'anti-raid (`👥 Membres` /
`🟢 En ligne`, qui doit savoir qui est réellement connecté pour exclure
les bots du compteur), Server Members pour l'anti-raid et pour que le bot
reçoive bien les événements de présence côté serveur.

Les "Privileged Gateway Intents" se trouvent dans l'onglet **Bot** de
chaque application. Les permissions se choisissent dans **OAuth2 → URL
Generator** (scope `bot` + `applications.commands`, pour les commandes
slash /ban, /raid-status, etc.) ; l'URL générée en bas de page sert à
inviter le bot sur le serveur.

Les commandes slash (`/raid-status`, `/ban-liste`, etc. — tickets-bot.js
n'en a aucune, tout y passe par boutons/menus) s'enregistrent au niveau du
serveur (pas globalement) : elles apparaissent **immédiatement** après un
redémarrage, pas besoin d'attendre — l'attente jusqu'à 1h ne concerne que
les commandes globales, qu'on n'utilise pas ici.

Pour le bot **Bienvenue**, après l'avoir invité, remonte son rôle
au-dessus du rôle "vérifié" dans Paramètres du serveur → Rôles (sinon il
n'aura pas le droit de l'attribuer). Le rôle Staff (`TICKETS_STAFF_ROLE_ID`
/ `ANTIRAID_STAFF_ROLE_ID`) doit être marqué "Mentionnable" (Paramètres du
serveur → Rôles) pour que les pings fonctionnent vraiment.

⚠️ **Embed Links** doit être accordée (couverte par `Administrator` ici,
mais à vérifier pour Bienvenue) — sans elle, poster un embed échoue avec
`DiscordAPIError[50013]: Missing Permissions`, même si "Send Messages" est
bon. Une permission accordée au rôle au niveau du **serveur** ne suffit
pas non plus si un salon a des **permissions personnalisées** (ex: lecture
seule pour `@everyone`) — dans ce cas, ajoute une surcharge explicite pour
le rôle du bot directement sur ce salon (icône ⚙️ → Permissions), les
réglages de salon passent toujours avant ceux du rôle (ça ne s'applique
pas à l'application Modération, `Administrator` ignore ces restrictions).

`WELCOME_CHANNEL_ID` s'obtient par clic droit sur le salon → Copier
l'identifiant (Mode développeur requis : Discord → Réglages → Avancés →
Mode développeur). Même méthode pour les IDs de rôle
(`TICKETS_STAFF_ROLE_ID`, `WELCOME_VERIFIED_ROLE_ID`) — crée d'abord ces
rôles dans Paramètres du serveur → Rôles s'ils n'existent pas encore (ex:
"Staff", "Membre").

### La base du serveur : accès bloqué avant vérification

Ce projet part du principe qu'un nouveau membre ne doit **rien voir** avant
d'avoir accepté les règles (bouton ✅ du bot bienvenue). C'est une question
de permissions de salon côté Discord, pas quelque chose qu'un bot peut
imposer à ta place :

1. Dans Paramètres du serveur → Rôles, assure-toi que `@everyone` n'a pas
   la permission **Voir le salon** sur tes catégories (sauf celle qui
   contient le salon des règles — `WELCOME_CHANNEL_ID` — qui doit rester
   visible de tous).
2. Donne la permission **Voir le salon** au rôle Membre (`WELCOME_VERIFIED_ROLE_ID`)
   sur chaque catégorie que tu veux débloquer une fois vérifié.

## Variables d'environnement

| Variable                    | Requis | Bot        | Description                                       |
|------------------------------|--------|------------|-----------------------------------------------------|
| `MOD_DISCORD_TOKEN`          | oui    | Modération (+ Tickets, Anti-raid) | Token de l'unique application partagée |
| `MOD_QUARANTINE_ROLE_ID`     | non    | Modération | Rôle quarantaine — si absent, ban direct sur scam/phishing |
| `MOD_VOICE_HUB_CHANNEL_ID`   | non    | Modération | Salon vocal "hub" — le rejoindre crée un salon vocal personnel |
| `MOD_PANEL_CHANNEL_ID`       | non    | Modération | Salon admin où poster le panneau de boutons (bannir/liste bannis/débannir/quarantaine) |
| `TICKETS_STAFF_ROLE_ID`      | oui    | Tickets    | Pingé pour les rendez-vous, accès aux fils/salons créés |
| `TICKETS_PANEL_CHANNEL_ID`   | oui    | Tickets    | Salon "Prendre un ticket" — les fils de ticket y sont créés |
| `TICKETS_STAFF_CHANNEL_ID`   | oui    | Tickets    | File d'attente + planification des rendez-vous (menus) |
| `TICKETS_CATEGORY_ID`        | non    | Tickets    | Catégorie où créer les salons de rendez-vous (vocal/texte) |
| `WELCOME_DISCORD_TOKEN`      | oui    | Bienvenue  | Token du bot                                          |
| `WELCOME_CHANNEL_ID`         | oui    | Bienvenue  | Salon où poster les règles + le bouton                |
| `WELCOME_ARRIVAL_CHANNEL_ID` | oui    | Bienvenue  | Salon où annoncer chaque nouvelle arrivée              |
| `WELCOME_VERIFIED_ROLE_ID`   | oui    | Bienvenue  | Rôle donné une fois vérifié                            |
| `ANTIRAID_ALERT_CHANNEL_ID`  | oui    | Anti-raid  | Salon des alertes (staff uniquement)                   |
| `ANTIRAID_STAFF_ROLE_ID`     | oui    | Anti-raid  | Rôle notifié en cas de raid                            |
| `ANTIRAID_JOIN_THRESHOLD`    | non    | Anti-raid  | Arrivées déclenchant le mode raid (défaut 6)           |
| `ANTIRAID_WINDOW_MS`         | non    | Anti-raid  | Fenêtre de détection en ms (défaut 10000)              |
| `ANTIRAID_ALLOWED_BOT_IDS`   | non    | Anti-raid  | IDs des bots autorisés, séparés par virgules — vide = protection inactive |
| `ANTIRAID_STATS_CATEGORY_ID` | non    | Anti-raid  | Catégorie existante pour les 2 salons stats — sans elle, le bot en crée une nouvelle |
| `GEMINI_API_KEY`             | oui pour Tickets/Anti-raid ; optionnelle pour Mod | Mod + Anti-raid + Tickets | Clé API Google AI (Gemini) — sans elle, Modération perd la modération de ton (IA), garde l'anti-scam par règles |
| `GEMINI_MODEL`               | non    | Mod + Anti-raid + Tickets | Force le même modèle partout (voir note ci-dessous) |
| `EVENT_STAFF_CHANNEL_ID`     | oui    | Événements | Salon staff où poster le panneau "Créer un événement" |
| `EVENT_CHANNEL_ID`           | oui    | Événements | Salon où annoncer l'événement créé |
| `EVENT_TIMEZONE`             | non    | Événements | Fuseau horaire pour l'heure saisie (défaut `Europe/Paris`) |
| `TICKET_DEV_ROLE_GIVER`      | oui    | Rôle Dev   | Salon du panneau "Devenir Dev" (vérification 100% IA) |
| `GITHUB_TOKEN`               | non    | Rôle Dev, Repo-Flex, Repo-Store | Évite la limite GitHub de 60 req/h sans authentification |
| `GEMINI_VISION_MODEL`        | non    | Rôle Dev   | Modèle utilisé pour juger une capture d'écran de code |
| `DEV_ROLE`                   | non    | Rôle Dev, Niveaux | ID du rôle Dev — sinon créé automatiquement et republié ici |
| `RECHERCHE_DEV_ROLE_ID`      | non    | Niveaux    | Rôle "Recherche de dev" du règlement — accès à la catégorie Niveau 10+ comme Dev |
| `REPO_FLEX_TICKET`           | oui    | Repo-Flex  | Salon du panneau "Flex mon repo" |
| `REPO_FLEX_CHANNEL`          | oui    | Repo-Flex  | Salon du classement Top 10 |
| `REPO_FLEX_TOP_CHANNEL_ID`   | non    | Repo-Flex  | Sépare le classement du salon de dépôt si défini |
| `REPO_STORE_TICKET`          | oui    | Repo-Store | Salon du panneau "Ajouter un repo" |
| `REPO_STORE_FORUM_ID`        | non    | Repo-Store | Salon Forum cible — sinon un forum par défaut déjà présent est utilisé |
| `LEVEL_CHANNEL`              | non    | Niveaux    | Salon du panneau d'explication + bouton "Récap" |
| `LEVELS_ANNOUNCE_CHANNEL_ID` | non    | Niveaux    | Salon où annoncer les montées de niveau |
| `LEVEL_MAX_ROLE`             | non    | Niveaux    | Niveau au-delà duquel le rôle "Niveau N" ne monte plus (défaut 30) |
| `CHOIX_LANGUE_STAFF`         | non    | Rôles de langage | Salon du panneau self-service de rôles "langage" |
| `AFK_VOICE_CHANNEL_ID`       | non    | Radio AFK  | Salon vocal où le bot diffuse en continu |
| `AFK_MUSIC_CHANNEL_ID`       | non    | Radio AFK  | Salon texte du panneau de contrôle (volume, demandes) |
| `AFK_AUDIO_DIR`              | non    | Radio AFK  | Dossier du catalogue local (défaut `audio/`) |
| `AUDIUS_API_KEY`             | non    | Radio AFK  | Pour les demandes de morceaux (Audius) |
| `FFMPEG_PATH`                | non    | Radio AFK  | Chemin vers un binaire ffmpeg (sinon `ffmpeg-static`) |
| `REFERRAL_XP_REWARD`         | non    | Niveaux, Parrainage | XP versée au parrain (défaut 200) — doit matcher la variable du même nom côté site |
| `SUPABASE_URL`               | non    | Niveaux, Parrainage | URL du projet Supabase — sans elle, pas de miroir pour le site (bots inchangés) |
| `SUPABASE_SERVICE_ROLE_KEY`  | non    | Niveaux, Parrainage | Clé **service_role** (jamais la clé anon du site !) du même projet |

⚠️ Toutes les variables ci-dessus pour les bots récents (Événements, Rôle
Dev, Repo-Flex, Repo-Store, Niveaux, Rôles de langage, Radio AFK,
Parrainage) sont détaillées dans [`.env.example`](.env.example) et dans
[CLAUDE.md](CLAUDE.md) — `securiter-bot.js` existe dans le repo mais n'est
**pas câblé** dans `index.js` actuellement, voir CLAUDE.md pour pourquoi.

Si les variables d'un bot manquent, seul ce bot ne démarre pas (message
clair dans les logs) — les autres continuent de fonctionner normalement.
Exceptions : `GEMINI_API_KEY` absente pour **Modération** ne l'empêche pas
de démarrer, ça désactive juste la modération de ton par IA (l'anti-scam
par règles continue de tourner) ; et **Tickets et Anti-raid dépendent
tous les deux entièrement de Modération** (même `Client` Discord) — sans
`MOD_DISCORD_TOKEN`, ni l'un ni l'autre ne démarre, quelles que soient
leurs propres variables.

**Modèles Gemini par défaut** (si `GEMINI_MODEL` n'est pas défini) :
`gemini-3.5-flash-lite` pour les tickets (rapide/économique, support
casual), `gemini-3.7-flash` pour la modération et l'anti-raid (décisions
avec de vraies conséquences — ban, kick — mieux vaut un modèle plus
capable).
⚠️ Si `GEMINI_MODEL` est défini (ici ou sur
bot-hosting.net), il écrase ces défauts et force le même modèle partout —
supprime-la si tu veux garder cette différenciation.

## Développement local

```bash
npm install
cp .env.example .env
# éditer .env avec les tokens/IDs des bots que tu veux tester
npm start
```

## Déploiement sur bot-hosting.net (gratuit, sans carte bancaire)

[bot-hosting.net](https://bot-hosting.net) est un hébergeur gratuit
spécialisé bots Discord, en ligne depuis 2021, aucune carte requise pour le
plan gratuit (256 Mo RAM / 20% CPU / ~500 Mo de disque). Largement
suffisant pour `data/*.json` (moderation-strikes, tickets, file d'attente...)
qui pèse en pratique quelques centaines de Ko au grand maximum —
pas besoin d'une vraie base de données pour ce volume, le stockage JSON
plat de `store.js` s'en sort très bien dans cette limite. Import direct
depuis GitHub. ⚠️ Les avis utilisateurs sont mitigés sur la stabilité du
plan gratuit (voir [Trustpilot](https://www.trustpilot.com/review/bot-hosting.net))
— teste avant de t'y fier à 100%.

1. Crée un compte sur [bot-hosting.net](https://bot-hosting.net).
2. **Créer un serveur** → choisis le runtime **Node.js**.
3. Dans l'onglet **Files** (ou pendant la création), clique l'icône
   **GitHub** → colle l'URL de ce dépôt (`https://github.com/Grenofar/botdevdc`),
   branche `main` → stratégie **"Replace all files"** (uniquement pour ce
   tout premier import, le dossier `data/` n'existe pas encore) → **Sync**.
4. Onglet **Startup** → vérifie que l'**Entry File (STARTUP_FILE)** pointe
   vers `index.js` (il démarre tous les bots automatiquement).
5. Onglet **Startup**/**Variables** → ajoute les variables du tableau
   ci-dessus, pour les bots que tu veux activer.
6. Démarre le serveur, vérifie dans la **console** que chaque bot annonce
   `Connecté en tant que ...`.

### Mettre à jour le bot après un `git push`

⚠️ **À partir de maintenant, utilise la stratégie "Merge" et plus jamais
"Replace all files"** pour les mises à jour : "Replace all files" supprime
tout ce qui est déjà sur le serveur avant de recopier le dépôt, ce qui
effacerait le dossier `data/` (avertissements, tickets, mémoire de
conversation, arrivées déjà annoncées) à chaque mise à jour du code.
"Merge" garde les fichiers existants et ne touche qu'à ceux
du dépôt (`data/` n'y est pas, donc jamais concerné).

Retourne dans l'onglet **Files** → icône **GitHub** → stratégie **"Merge"**
→ **Sync**, puis redémarre le serveur. Ce n'est pas automatique à chaque
push — il faut recliquer sur Sync à chaque mise à jour.

## Site (`sitedcdevfr/`) et base de données unique

Site Next.js séparé (dépôt GitHub [`Grenofar/sitedcdevfr`](https://github.com/Grenofar/sitedcdevfr),
déployé sur Vercel) : connexion via Discord (Supabase Auth), vérification
d'âge (RGPD), niveau/XP, génération d'un lien de parrainage, soumission de
repos sur repo-flex/repo-store. Les bots Discord restent la source de
vérité pour tout ce qui touche Discord ; Supabase ne reçoit qu'un miroir
de ce que le site doit lire/écrire. Détail complet : section "Le site" de
[CLAUDE.md](CLAUDE.md).

1. **Supabase** : projet `sqdnelplpydmqdrjbhtf` (org grenofar /
   grokakala@proton.me, région eu-central-1). Applique
   [`sitedcdevfr/supabase/migrations/0001_init_dcdevfr_site_schema.sql`](sitedcdevfr/supabase/migrations/0001_init_dcdevfr_site_schema.sql)
   via le SQL Editor du dashboard (pas encore automatisé). Dans
   **Authentication → Providers**, active **Discord** (Client ID/Secret de
   l'application OAuth2 Discord — Developer Portal → OAuth2 → ajoute
   `https://<ton-projet>.supabase.co/auth/v1/callback` comme Redirect URI).
2. **Vercel** : projet relié au dépôt `sitedcdevfr`. Variables
   d'environnement à renseigner (voir
   [`sitedcdevfr/.env.example`](sitedcdevfr/.env.example)) :
   `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`, `DISCORD_BOT_TOKEN` (le même bot que
   `MOD_DISCORD_TOKEN`), `DISCORD_GUILD_ID`, `DISCORD_REFERRAL_CHANNEL_ID`,
   `NEXT_PUBLIC_DISCORD_INVITE_URL`. ⚠️ `SUPABASE_SERVICE_ROLE_KEY` et
   `DISCORD_BOT_TOKEN` ne doivent **jamais** être préfixées `NEXT_PUBLIC_`.
3. **Côté bots** (ce dépôt) : ajoute `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`
   (voir tableau ci-dessus) pour que `levels-bot.js`/`referral-bot.js`
   poussent leurs données vers Supabase — facultatif, les bots tournent
   normalement sans.

## Utilisation

**Modération** : automatique sur tout le serveur, rien à faire. Les
**fichiers dangereux** (`.exe`, `.scr`, `.bat`, `.msi`, `.jar`, `.lnk`...,
exécutables déguisés en image/autre fichier, exécutables cachés à la fin
d'une image, archives ZIP contenant un exécutable) sont supprimés et
comptent comme un avertissement (3ᵉ = ban), y compris pour le staff.
Limites : fichiers > 8 Mo vérifiés par leur extension seulement, archives
`.rar`/`.7z` non inspectées, `.js`/`.py`/`.sh`/`.ps1` autorisés (serveur de
devs). Les
**messages modifiés** sont re-vérifiés (anti-phishing + ton) comme les
nouveaux — limite : seuls les messages reçus depuis le dernier démarrage du
bot sont suivis (cache discord.js). ⚠️ La
modération de ton (insultes/harcèlement/propos haineux et abus des bots)
**nécessite `GEMINI_API_KEY`** — sans cette clé, le bot tourne quand même
mais seul l'anti-scam/phishing ci-dessous reste actif. Avec la clé : 1ʳᵉ
infraction = avertissement **en message privé** (motif + exemple générés
par l'IA) — si les MP sont fermés, l'avertissement passe dans le salon à
la place. 2ᵉ = bannissement (avec tentative de MP juste avant, puisqu'après
le ban ce ne sera plus possible).

`/ban-liste` (permission **Bannir des membres**) affiche jusqu'à 25 des
membres actuellement bannis (pseudo, ID, motif). `/deban <id>` débannit —
copie l'ID depuis `/ban-liste` — et remet son compteur d'avertissements à
zéro, pour éviter qu'une infraction mineure le re-bannisse instantanément
au seuil déjà atteint.

**Panneau admin** : si `MOD_PANEL_CHANNEL_ID` est configuré, ce panneau se
poste tout seul dans ce salon au démarrage — trois contrôles : **📋 Liste
des bannis** et **🔓 Débannir** (ouvre une fenêtre pour taper l'ID),
réservés à la permission **Bannir des membres** ; **🔓 Lever une
quarantaine** (menu pour choisir directement un membre, visible seulement
si `MOD_QUARANTINE_ROLE_ID` est configuré), réservé à **Gérer les rôles**.
Les commandes slash restent toujours disponibles en parallèle, où que tu
sois — ce panneau est une commodité, pas un remplacement. La restriction
"admins uniquement" du salon lui-même est une permission Discord à poser
toi-même (le bot vérifie déjà la permission requise à chaque clic, donc
rien ne casse si quelqu'un d'autre voit le salon par erreur, mais autant
le garder propre).

**Anti-scam/phishing** : détection par motifs (regex), pas par Gemini —
faux liens Nitro/Discord/Steam (`discrod`, `dlscord-nitro`,
`steamcommunlty`, etc.). Ne touche jamais au compteur d'avertissements
habituel — c'est une conséquence à part, indépendante de la modération de
ton classique.

Si `MOD_QUARANTINE_ROLE_ID` est configuré : la personne est mise en
**quarantaine** au lieu d'être bannie — rôle Membre retiré (variable
`WELCOME_VERIFIED_ROLE_ID`, optionnelle), rôle quarantaine ajouté, accès
au serveur limité à un salon `#quarantaine` créé automatiquement (visible
par le rôle quarantaine et, si `TICKETS_STAFF_ROLE_ID` est défini, par le
staff) où elle peut plaider son cas. `/quarantaine-lever <joueur>`
(permission **Gérer les rôles**) annule la quarantaine : retire le rôle
quarantaine, redonne le rôle Membre.

Si `MOD_QUARANTINE_ROLE_ID` n'est **pas** configuré : comportement
précédent, **bannissement immédiat** sans avertissement préalable — un
lien de ce genre vient presque toujours d'un compte compromis.

⚠️ Liste de motifs non exhaustive (arms race classique du phishing) — à
enrichir dans `moderation-bot.js` (`PHISHING_PATTERNS`) si de nouveaux
patterns apparaissent sur le serveur.

**Créer un salon vocal** : crée toi-même un salon vocal "hub" (par ex.
`➕ Créer un salon vocal`, visible par `@everyone`, dans la catégorie de ton
choix) et colle son ID dans `MOD_VOICE_HUB_CHANNEL_ID`. Dès qu'une personne
le rejoint, le bot crée un salon personnel (`🔊 Vocal de <pseudo>`) dans la
**même catégorie** et l'y déplace immédiatement — le hub lui-même reste
disponible pour la prochaine personne. Le nouveau salon apparaît toujours
en bas de la catégorie (comportement par défaut de Discord à la création),
donc les plus anciens restent au-dessus.

Un panneau de 3 boutons est posté dans le **chat intégré** de ce salon
vocal (chaque salon vocal Discord a son propre chat texte), utilisable
uniquement par son créateur — un clic par quelqu'un d'autre répond juste
"Seul·e le créateur de ce salon peut faire ça" :
- **✏️ Renommer** — ouvre une fenêtre pour taper le nouveau nom.
- **👋 Kick** — propose un menu avec les personnes actuellement dans le
  salon (sauf toi-même) ; en choisir une la déconnecte du vocal.
- **💬 Statut du salon** — ouvre une fenêtre pour définir (ou effacer, en
  laissant vide) le statut affiché sous le nom du salon dans la liste des
  salons.

Sur ce salon précis, et lui seul, le créateur reçoit aussi les permissions
Discord natives correspondantes (**Gérer les salons**, **Déplacer des
membres**, **Définir le statut du salon**) — il peut donc aussi bien
utiliser les menus natifs Discord (⚙️ du salon, clic droit → Déconnecter)
que les boutons, au choix. `@everyone` se voit explicitement refuser
**Définir le statut du salon** sur ce salon : sans ça, n'importe qui
connecté pourrait changer le statut via le menu natif Discord, pas
seulement le créateur.

Le salon se supprime automatiquement ~15s après être redevenu vide (y
compris si le créateur part en laissant d'autres personnes dedans — il
reste juste vide une fois qu'elles partent aussi). État des propriétaires
gardé en mémoire uniquement (pas persisté) : un redémarrage du bot pendant
qu'un salon temporaire existe le laisse orphelin (plus de suppression
automatique pour celui-là), cas limite acceptable pour des salons
éphémères.

⚠️ **Vocal non couvert** : la modération de ton ne s'applique qu'au texte. Un bot
ne peut être que dans un seul salon vocal à la fois par serveur, et
transcrire/écouter la voix des membres pose un vrai problème de
consentement (lois sur l'enregistrement, politique de Discord,
probablement des mineurs sur le serveur) en plus d'être trop lourd pour
l'hébergement actuel — volontairement pas implémenté. À la place :
`/signaler-vocal` (bot anti-raid, voir plus bas) permet à n'importe qui
d'alerter le staff sur un salon vocal précis, pour qu'un humain aille
juger par lui-même — pas de transcription, pas de décision automatique.

**Tickets** : le bouton « Prendre un ticket » se poste tout seul dans
`TICKETS_PANEL_CHANNEL_ID` au démarrage du bot.

Au clic, un **fil privé** s'ouvre dans ce même salon (invisible sauf pour
la personne et le staff — `ManageThreads` est donné au rôle staff sur ce
salon au démarrage, donc pas besoin d'ajouter chacun manuellement). Le fil
s'ouvre avec un avertissement : ce ticket est analysé par une IA. ⏳ **1
ticket maximum tous les 3 jours par personne** — pensé pour ne pas
saturer le forfait Gemini gratuit, pas pour punir qui que ce soit.

L'IA mène l'entretien : elle pose des questions tant qu'elle n'a pas assez
d'informations pour juger (pas de verdict après un seul message, sauf
s'il est déjà complet et sans ambiguïté). Une fois qu'elle a assez
d'éléments, elle conclut avec trois choses :

- Un **résumé** factuel (visible dans la liste d'attente si le ticket y
  arrive).
- Une **gravité de 1 à 5** (1 = mineur, 5 = urgent/critique).
- Une **décision** : si c'est un troll/abus détecté, un avertissement est
  envoyé via `moderation-bot.js` (même compteur que la modération
  classique — 3ᵉ avertissement toutes sources confondues = ban) et le
  ticket se ferme là ; si ça ne nécessite pas d'admin, le ticket se ferme
  simplement ; sinon, le ticket est ajouté à la **liste d'attente**.

⚠️ Si Gemini est indisponible (erreur réseau ou quota gratuit dépassé), le
ticket est **escaladé directement** en liste d'attente plutôt que de
laisser la personne sans réponse — mieux vaut un passage par le staff
non nécessaire qu'une personne ignorée.

La **liste d'attente** s'affiche dans `TICKETS_STAFF_CHANNEL_ID`, un
message vivant (édité, pas reposté) listant chaque ticket en attente avec
son résumé, triés par gravité — **le plus grave tout en bas**. Un menu
déroulant permet de choisir un ticket à planifier : le staff choisit
ensuite un **jour**, puis une **heure**, via deux menus déroulants qui se
reconstruisent à chaque ouverture en fonction de l'heure actuelle (donc
toujours des créneaux à venir, sans tâche de fond à maintenir) —
**aucune commande à taper**, accessible à n'importe qui a le rôle staff.

À l'heure du rendez-vous, le bot crée automatiquement un salon **vocal ou
texte** (déduit par l'IA depuis la conversation d'entretien — "voice" si
quelque chose l'indiquait, "text" par défaut), privé à la personne + au
rôle staff, et les ping tous les deux. **10 minutes** pour se présenter
(rejoindre le vocal, ou écrire dans le texte) : passé ce délai, le salon
est supprimé, le rendez-vous retiré de la liste, la personne reçoit un MP
l'informant qu'elle a manqué son rendez-vous, et un avertissement est
appliqué via `moderation-bot.js` (même compteur que la modération
classique). Si elle se présente à temps, le bot se retire simplement de
l'équation — à la personne et au staff de continuer dans ce salon, fermé
manuellement via le bouton 🔒 (staff ou propriétaire) une fois terminé.

⚠️ Les entretiens IA en cours ne sont **pas persistés** (contrairement à
la liste d'attente, qui l'est) — un redémarrage du bot pile pendant un
entretien le perd ; la personne peut en ouvrir un nouveau après le délai
habituel. Les horaires de rendez-vous utilisent le fuseau horaire du
serveur d'hébergement, pas celui de chaque membre.

**Bienvenue** : l'embed de règlement (icône du serveur, sections
Règles/Modération/Anti-raid, footer) se poste tout seul dans
`WELCOME_CHANNEL_ID` au démarrage du bot. Chaque nouvelle arrivée déclenche
en plus une annonce (avatar, @pseudo, lien vers le salon des règles pour
débloquer le rôle Membre) dans `WELCOME_ARRIVAL_CHANNEL_ID` —
**au plus une fois par 24h par personne** (mémorisé dans
`data/welcome-announced.json`), pour éviter le spam si quelqu'un
rejoint/quitte/rejoint le serveur plusieurs fois dans la journée. Le
bouton ✅ (après lecture des règles) attribue le rôle
Membre — configure les permissions de tes salons pour qu'ils exigent ce
rôle si tu veux vraiment bloquer l'accès avant vérification (voir la
section "La base du serveur" plus haut).

**Anti-raid** : automatique, rien à faire par défaut. Dès que
`ANTIRAID_JOIN_THRESHOLD` arrivées se produisent en moins de
`ANTIRAID_WINDOW_MS`, le bot :

1. Passe le niveau de vérification du serveur à **"Téléphone vérifié"**
   (le plus strict que Discord propose) ;
2. Coupe les invitations et les messages privés sur tout le serveur pendant
   10 min (fonction "Security Actions" native de Discord) ;
3. Note chaque nouvel arrivant (âge du compte, avatar par défaut, pseudo en
   pattern) et sanctionne automatiquement selon le score : **kick** si très
   suspect, **timeout 1h** si moyennement suspect, rien si le profil est
   banal (garde-fou : jamais plus de 50 kicks automatiques par épisode) ;
4. Alerte `ANTIRAID_ALERT_CHANNEL_ID` en pingant `ANTIRAID_STAFF_ROLE_ID`,
   avec la liste des comptes de la vague, puis complète l'alerte avec
   l'analyse de Gemini sur le pattern des pseudos (générés/coordonnés vs
   croissance organique) ;
5. Revient à la normale (niveau de vérification et invitations/MP restaurés
   exactement comme avant) après 5 min sans nouvelle arrivée suspecte.

Commandes (réservées à la permission **Gérer le serveur**) :
- `/raid-status` — état actuel, nombre d'arrivées suivies, niveau de
  vérification en cours.
- `/lockdown [minutes]` — déclenche un verrouillage manuel (par défaut
  10 min), pour réagir à quelque chose que la détection automatique n'a
  pas capté.
- `/unlock` — lève le verrouillage en cours, automatique ou manuel.

**Signalement vocal** : `/signaler-vocal [raison]`, utilisable par
n'importe qui (pas réservée au staff), signale le salon vocal où la
personne qui tape la commande est **actuellement connectée**. Poste une
alerte dans `ANTIRAID_ALERT_CHANNEL_ID` avec qui a signalé, quel salon,
le motif (optionnel), et la liste de qui s'y trouve — le staff va ensuite
écouter par lui-même. Volontairement **pas de transcription ni d'écoute
automatique du vocal** (voir plus haut, section Modération) : ce n'est
qu'une alerte, jamais une décision automatique.

⚠️ **Les seuils par défaut sont un point de départ**, pas une vérité
universelle — un gros serveur avec une croissance organique rapide peut
déclencher de faux positifs avec `ANTIRAID_JOIN_THRESHOLD=6`. Augmente-le si
besoin. Le kick/timeout automatique repose sur des heuristiques (âge du
compte, avatar, pattern de pseudo), pas une certitude : un utilisateur
légitime avec un compte tout neuf peut être timeout par erreur — vérifie
`/raid-status` et les logs après un épisode.

**Anti-bot** : tout compte bot qui rejoint le serveur et dont l'ID n'est
pas dans `ANTIRAID_ALLOWED_BOT_IDS` est **banni instantanément**, avec une
alerte dans `ANTIRAID_ALERT_CHANNEL_ID`. ⚠️ Tant que cette variable est
vide/absente, la protection est **inactive** (aucun bot n'est banni) —
volontaire, pour ne pas risquer de bannir l'une des 2 applications
légitimes du projet sur un serveur pas encore configuré. Remplis-la avec
les 2 IDs (Modération et Bienvenue) **avant** d'inviter un nouveau bot,
sinon il sera banni à son arrivée (clic droit sur le bot dans la liste des
membres → Copier l'identifiant).

**Statistiques serveur** : au démarrage, le bot anti-raid crée (si besoin)
une catégorie `📊 STATISTIQUES` avec 2 salons vocaux non-rejoignables —
`👥 Membres : N` et `🟢 En ligne : N`. Pour les poser dans une catégorie
que tu as déjà créée au lieu d'en générer une nouvelle, renseigne
`ANTIRAID_STATS_CATEGORY_ID`. **Temps réel**, pas de sondage : le
bot est informé immédiatement (arrivée, départ, passage en ligne/hors
ligne) via le Gateway Discord — dès qu'un compteur change, le renommage se
déclenche tout de suite s'il ne date pas de moins de 6 min, sinon il est
programmé pile pour la fin de ce délai (jamais plus tard que nécessaire).
Ce délai de 6 min n'est pas arbitraire : Discord limite le renommage d'un
salon à 2 fois par 10 min, donc c'est le minimum sûr pour ne jamais
échouer un renommage. Une resynchronisation de sécurité tourne aussi
toutes les 30 min, au cas où un événement de présence serait manqué (rare,
mais Discord ne garantit pas une livraison à 100% sur les gros serveurs).
Les **bots ne sont jamais comptés** dans les deux chiffres (seulement les
vrais membres humains) — ça demande de connaître le statut de présence de
chaque membre, d'où l'intent **Presence Intent** à activer en plus (voir
plus haut). Aucune variable à ajouter, ça marche dès que le bot anti-raid
est configuré et l'intent activé.

⚠️ **À savoir (général)** : la classification de modération est faite par
une IA, elle peut se tromper (faux positifs comme faux négatifs) — teste
sur un serveur non critique avant de l'activer en production. Chaque
message envoyé sur le serveur déclenche un appel à l'API Gemini (bot
modération) : sur un serveur très actif, ça peut consommer vite le quota
gratuit. Les avertissements de modération, les tickets ouverts, la mémoire
de conversation et les arrivées déjà annoncées survivent à un redémarrage
(sauvegardés dans `data/`) ; seul l'état anti-raid reste en RAM (par nature
éphémère — un raid détecté 10 minutes avant un redémarrage n'a plus de sens
à "reprendre").
