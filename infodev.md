ici on mets les idées, ce qui a été fais, quannd, et proposeition, genre ajoute de categorie salons etc 
# 🛠️ CAHIER DES CHARGES & DEV LOG — DEPLOYMENT & BOT CONFIG

> **Projet :** Refonte & Infrastructure Discord  
> **Serveur :** Dev | France  
> **Statut :** En cours / Actif  

---

## 📅 1. TIMELINE & MISE À JOURS

### 🚀 Phase 1 : 23/10 — Lancement & Socle Initial
- [x] Refonte complète de la structure des catégories et des salons.
- [x] Normalisation des titres à **34 caractères** pour une symétrie visuelle parfaite.
- [x] Intégration et paramétrage des bots de base (Accueil, Moderation & Sécurité).

### ⚙️ Phase 2 : 28/10 — Optimisation & Automatisation
- [ ] **Changement de structure :** Ajustement fin des permissions par rôle.
- [ ] **Amélioration des Bots :**
  - Configuration des messages d'accueil personnalisés.
  - Mise en place des logs de modération.
  - Attribution automatique des rôles à l'arrivée (Auto-role).
- [ ] **Système de Tickets :** Implémentation du bot de support pour l'équipe Staff (`# 🎫・ouvrir-un-ticket`).

### 🌐 Phase 3 : 28/10 — Site web + parrainage + Niveau 10+
- [x] Site `sitedcdevfr/` (Next.js/Vercel) : connexion Discord via Supabase
      Auth, vérification d'âge RGPD (`SITE_MIN_AGE`, défaut 16 ans),
      mentions légales/CGU/confidentialité, affichage niveau/XP, génération
      de lien de parrainage, formulaires repo-flex/repo-store.
- [x] Base de données unique : Supabase reste un **miroir** (niveaux,
      parrainage, profils, soumissions site) ; les bots Discord restent la
      source de vérité, `data/*.json` ne change pas. Décision prise pour
      limiter le risque de régression sur modération/tickets/antiraid déjà
      en prod — voir CLAUDE.md pour le détail.
- [x] Système de parrainage : lien généré depuis le site = vraie invitation
      Discord, `referral-bot.js` détecte qui l'a utilisé et verse
      `REFERRAL_XP_REWARD` (défaut 200 XP) au parrain.
- [x] Déblocage "Niveau 10+" : nouvelle catégorie accessible aux membres
      niveau 10+, **et** aux rôles **Dev** et **Recherche de dev** du
      règlement (accès indépendant du niveau pour ces deux rôles). Catégorie
      séparée "Dev only" réservée au seul rôle Dev.
- [ ] **À faire** : brancher le poller repo-flex/repo-store qui lit les
      soumissions faites depuis le site (`site_submissions`) et rejoue la
      vérification GitHub/Gemini — pas encore écrit, voir CLAUDE.md
      ("Le site" → repo-flex/repo-store depuis le site).
- [ ] **À faire** : appliquer la migration SQL Supabase (
      `sitedcdevfr/supabase/migrations/0001_init_dcdevfr_site_schema.sql`)
      — pas encore exécutée, l'outil de migration automatique n'est pas
      autorisé dans cet environnement.
- [ ] **Décision en attente** : `securiter-bot.js` existe dans le repo mais
      n'est câblé nulle part (`index.js` ne le démarre pas) — le réactiver,
      le supprimer, ou documenter un déploiement séparé ?

---

## 🤖 2. CONFIGURATION DES BOTS & MODULES

### 🛡️ Bot de Modération & Sécurité
- **Auto-Mod :** Anti-spam, blocage des liens d'invitation Discord non autorisés.
- **Logs :** Canal dédié à la traçabilité des actions staff (`# 🚨・sécurité`).

### 🎫 Bot de Tickets / Support
- **Catégorie cible :** `───〔 🎫・SUPPORT & TICKETS ───`
- **Rôles d'accès :** `@Administrateur`, `@Modérateur`, `@Helper`.
- **Options du menu déroulant :**
  1. `❓ Question / Aide Générale`
  2. `🐛 Signalement de Bug`
  3. `🤝 Demande de Partenariat / Recrutement`

---

## 👥 3. ROLES & HIÉRARCHIE

| Rôle | Couleur | Affichage Séparé | Description |
| :--- | :---: | :---: | :--- |
| `👑 ・ Fondateur` | Gold | Oui | Gestion globale du projet |
| `🛡️ ・ Administrateur` | Rouge | Oui | Gestion technique & modération haute |
| `🔨 ・ Modérateur` | Bleu | Oui | Maintien de l'ordre et réponse aux tickets |
| `🤖 ・ Bots` | Cyan | Oui | Profils applicatifs automatisés |
| `💡 ・ Ambassadeur` | Vert | Oui | Membres actifs participant à la croissance du serveur |
| `👥 ・ Membre` | Gris | Non | Rôle par défaut |

---

## 📌 4. CHECKLISTS DE DÉPLOIEMENT
changer js bot 
push git 
C'est tout !






info supplémentaire ; 
- ajouter des salon dev jeu etc 
