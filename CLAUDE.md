# Social Master

Planificateur de publications pour Instagram, TikTok, YouTube et une Page Facebook. On importe un média, on écrit la légende, on choisit l'heure : l'app publie seule. Elle se pilote aussi depuis Claude (serveur MCP). Usage personnel, quelques comptes, tout sur des offres gratuites.

- Production : https://social-master-jitq.onrender.com (Render). Santé : `/api/healthz` (état du site et du moteur + commit déployé) ; `?strict=1` répond 503 si le moteur est arrêté.
- **Le dépôt est PUBLIC** : jamais de secret, de nom de personne, d'e-mail personnel, de téléphone ni d'identifiant de compte, y compris ici, dans les commentaires et dans les messages de commit. Ne jamais y décrire une faille encore ouverte.

## Où trouver quoi

| Besoin | Fichier |
|---|---|
| Règles à jour | ce fichier (il gagne en cas de différence) |
| Pourquoi un choix a été fait, essais réels, docs officielles lues | [docs/historique.md](docs/historique.md) |
| Déployer, revenir en arrière, sauvegarder, changer une clé, surveiller | [docs/exploitation.md](docs/exploitation.md) |
| Variables d'environnement, commentées | [.env.example](.env.example) |
| Modèle de données | [prisma/schema.prisma](prisma/schema.prisma) |

**« CLAUDE.md §37 » dans le code = le paragraphe 37 de docs/historique.md** (`grep -n "^## 37" docs/historique.md`). Ces numéros ne changent jamais. Lire le paragraphe cité avant de toucher au code qui le cite : il raconte presque toujours une panne réelle.

Garder ce fichier court : une règle durable s'ajoute ici en une ou deux lignes, le récit va dans docs/historique.md (§ 46 et suivants).

## Commandes

```bash
npx prisma dev -d          # base locale (Postgres allégé, en arrière-plan)
npx prisma db push         # met la base locale au niveau du schéma
npm run dev                # app sur http://localhost:3000
npx tsc --noEmit           # types
npm test                   # toute la suite : arrêter d'abord « npm run dev »
npx vitest run src/lib/quota.test.ts   # un seul fichier
npx eslint src/…           # style
```

- **`npm test`, jamais `npx vitest run` seul** pour toute la suite : `scripts/test.sh` lance 3 groupes, chacun sur un moteur `prisma dev` redémarré. Dans un seul lancement, les suites pg-boss se gênent sur ce moteur (pas sur un vrai Postgres).
- `prisma dev` n'accepte qu'une transaction à la fois : pas de test de transactions simultanées, et des requêtes en série dans les pages (tableau de bord) plutôt qu'un `Promise.all`.
- **Jamais `prisma migrate dev`** : il n'y a pas de migrations, le schéma s'applique avec `prisma db push`, aussi au démarrage en production. N'ajouter que des colonnes facultatives ou avec une valeur par défaut.
- Aucun test n'appelle une vraie plateforme : les réponses réseau sont simulées.
- GitHub Actions lance types + tests à chaque envoi (`.github/workflows/tests.yml`). Il informe, il ne bloque pas le déploiement.

## Architecture

Un seul service Node sur Render : Next.js 16 (App Router, Server Actions) **et** le worker pg-boss dans le même processus (démarré par `src/instrumentation.ts`). Postgres chez Supabase, fichiers dans Cloudflare R2, un Worker Cloudflare pour les gros transferts.

```
src/app/(app)/         pages connectées : dashboard, calendar, composer (+ bulk), library, history, stats, connections, settings
src/app/(auth)/, legal/, page.tsx   connexion, inscription, pages légales, accueil public (lu par les revues TikTok / Google / Meta)
src/app/api/           healthz, m (médias signés), media (envoi), oauth/<réseau>, oauth/mcp + mcp (connecteur Claude), session
src/lib/actions/       Server Actions
src/lib/providers/     un fichier par réseau : OAuth et appels d'API, rien d'autre
src/lib/scheduler.ts   programmer, reprogrammer, publier maintenant ; bulk-scheduler.ts = en masse
src/lib/errors.ts      classe les erreurs de chaque réseau : à réessayer ou non, message en français
src/lib/mcp/           serveur MCP et OAuth 2.1 du connecteur Claude
src/worker/            files pg-boss : publication, réconciliation, jetons, stockage, statistiques…
cloudflare/media-worker/   Worker des médias (déployé à part : npx wrangler deploy)
local-mcp/             envoi de fichiers depuis le Mac (MCP local, ligne de commande, extension Claude)
scripts/               démarrage, tests, sauvegarde, restauration, changement de clé
```

**Vie d'un post** : `Post` (légende, heure) → une `PostTarget` par compte visé → un `PublishJob` + un job pg-boss par cible. Le worker prend le job à l'heure, passe la cible en `PROCESSING`, publie, écrit `PUBLISHED`, `SENT_TO_INBOX` (brouillon TikTok), `PLATFORM_SCHEDULED` (YouTube publiera seul) ou `FAILED`, puis recalcule l'état du post (`post-status.ts`). Toutes les 5 min, `reconcile` rattrape ce qui est resté bloqué (job de 20 min au plus, cible conclue après 30 min sans activité).

**Files** (`src/worker/index.ts`, heures UTC) : `publish`, `media-import` ; `reconcile` (*/5 min) ; `youtube-thumbnail`, `youtube-publication` ; `instagram-stats` (toutes les 6 h) ; `token-refresh` (8 h, et à chaque démarrage) ; `storage-check` (9 h) ; `media-cleanup` (10 h) ; `orphan-sweep` (le 1er du mois). Chaque file a son propre rythme d'interrogation : ne pas remettre le défaut de 2 s, il consommait la bande passante de Render (§42).

## Règles non négociables

1. **Jamais de double publication.** Une cible `PUBLISHED`, `SENT_TO_INBOX` ou `PLATFORM_SCHEDULED` n'est jamais renvoyée. Avant toute reprise, vérifier chez le réseau ce qui existe déjà (`tiktokPublishId`, `platformOptions.fbVideo`, et `publishTrace` écrite **avant** l'appel qui publie : `publish-trace.ts`). Dans le doute, échouer (`check_before_retry`) et le dire plutôt que renvoyer. Plus de 3 h de retard : pas publié (`late_not_published`), l'utilisateur décide.
2. **Post, `PublishJob` et job pg-boss s'écrivent dans UNE transaction** (`dbFromPrismaTx`). Jamais de post « programmé » sans job.
3. **Dates en UTC en base**, affichage et saisie dans le fuseau de l'utilisateur (`formatInTimeZone`, jamais le fuseau du serveur).
4. **Jetons chiffrés** (`crypto.ts`), jamais envoyés au navigateur, jamais dans un journal ni une erreur.
5. **Toute lecture ou écriture filtre par `userId`** issu de `verifySession()` (pages, actions) ou du jeton Bearer (MCP). `src/proxy.ts` ne lit que la signature du cookie : ce n'est pas une protection suffisante à lui seul.
6. **Un fichier `"use server"` n'exporte que des fonctions prévues pour le navigateur** : chaque export est un point d'entrée public, à protéger et valider (zod). Le reste va dans un module `server-only`.
7. **Les échecs se voient** : message clair en français sur la cible, journal, alerte Telegram si configurée (`notifyTelegram(message, { userId })` : toujours donner l'utilisateur concerné ; sans lui, le message part au propriétaire). Jamais de `catch` muet sur une publication.
8. **Vérifier la doc officielle avant de coder contre une API**, et noter la date. Les limites changent, la mémoire se trompe.
9. **Une correction de comportement vient avec un test qui échoue sans elle.** Un test existant ne se modifie que s'il décrivait l'ancien comportement.
10. **Coût zéro** : pas de service payant ni de grosse sortie réseau par Render (vidéos = Worker Cloudflare).

## Style

- Interface, messages et commentaires en **français simple** ; code, noms et commits en anglais (`fix(scope): …`).
- Un commentaire dit **pourquoi** (contrainte, panne vécue), pas ce que fait la ligne.
- La correction la plus petite qui règle vraiment le problème. Pas d'option ni d'abstraction « au cas où ».
- Composants **Base UI, pas Radix** : pas de `asChild` ; un lien qui ressemble à un bouton = `buttonVariants` sur `<Link>`. L'`id` d'une `Checkbox` va sur son champ caché : tester le `<Label htmlFor>`.
- Rien de propre au navigateur (localStorage, heure locale) au premier rendu : le lire dans un effet.

## Pièges techniques

- **Next.js 16** : `src/proxy.ts` remplace `middleware.ts` ; `cookies()`, `headers()`, `params` et `searchParams` sont asynchrones. En cas de doute, lire `node_modules/next/dist/docs/`.
- **Le worker ne se recharge pas à chaud** : relancer `npm run dev` après une modification dans `src/worker/` ou ce qu'il importe.
- **Render est derrière un proxy** : construire les adresses avec `appUrl()`, jamais avec l'origine de la requête.
- **Supabase** : adresse « Session pooler » obligatoire (Render ne joint pas l'adresse directe, en IPv6 ; le « Transaction pooler » casse pg-boss sans le dire). Les paramètres SSL de l'URL sont retirés par `db-ssl.ts`, sinon `pg` les laisse écraser la configuration.
- **RLS** activée sur toutes les tables à chaque démarrage (`prisma/enable-rls.sql`) : l'app passe par son rôle propriétaire, l'API publique de Supabase ne voit rien. Une nouvelle table est couverte sans rien faire.
- **Prisma 7** : client généré dans `src/generated/prisma` (ignoré par git). Après un changement de schéma : `npx prisma generate`.
- **SDK MCP épinglé en 1.32.3** : ne pas le monter sans relancer les tests du connecteur.
- **Sessions** : cookie signé de 30 jours portant `sessionVersion`. `dal.ts` le compare à la base ; augmenter `User.sessionVersion` ferme toutes les sessions. Un cookie sans version vaut 0. Session périmée → `/api/session/expired`, qui efface le cookie (sinon boucle avec `proxy.ts`).
- **Inscription** : fermée en production sans `SIGNUP_CODE` ; sinon, code d'invitation demandé.
- **`/api/m/…`** (médias servis par Render) répond 404 dès que le Worker Cloudflare est configuré.

## Pièges par réseau

**Plusieurs comptes par réseau** sont permis (§44) : tout code qui cherche « le » compte Instagram doit prendre un identifiant de compte. Un post vise au plus un compte par réseau. Compte principal = `isPrincipal`, sinon le plus ancien : passer par `principalAccount()`. Compte à reconnecter = on avertit (`accountWarning()`), on ne bloque pas. Une ligne `SocialAccount` FACEBOOK n'est pas un compte TikTok : traiter chaque réseau explicitement, jamais par un `else`.

**Instagram** (§2, 22, 28, 34, 37, 43)
- API « Instagram Login », compte professionnel obligatoire. `META_APP_ID` = identifiant du produit Instagram, différent de `FACEBOOK_APP_ID`.
- Instagram télécharge le média à son URL : elle doit être publique. Images en **JPEG** seulement (`image-convert.ts` convertit).
- Classer les erreurs par **code**, pas par le texte. Les permissions reviennent en liste à virgules.
- Un scope ajouté n'agit qu'après « Reconnecter ». Jeton de 60 jours, rafraîchi chaque jour s'il approche de la fin.

**TikTok** (§2, 19, 23, 27, 32, 33, 41, 45)
- Brouillons seulement (`video.upload`) : l'utilisateur termine dans l'app TikTok. **La légende n'est pas transmise**, d'où l'alerte Telegram qui la contient. **5 brouillons en attente par 24 h** et par compte (`quota.ts`).
- Déposé à l'heure prévue par défaut, tout de suite avec `draftTiming: "now"`.
- Un `publish_id` obtenu n'est **jamais** renvoyé : on suit son état (sinon, brouillon en double).
- Vidéo de plus de 64 Mo : plusieurs morceaux, avec `Content-Length`. Jeton de 24 h : `freshTikTokAccessToken()` juste avant chaque usage.
- L'`open_id` dépend des clés de l'app : changer de clés crée un « nouveau » compte, à fusionner (`social-account-merge.ts`).
- Revue TikTok : icône du site, favicon et icône du portail identiques ; page d'accueil publique et présentable.

**YouTube** (§25, 37, 38, 39, 47)
- Une vidéo publique programmée au moins 15 min à l'avance part **tout de suite**, privée avec `publishAt` ; YouTube la publie. Reprogrammer ou annuler modifie ou supprime la vidéo déjà chez YouTube.
- `videos.update` **remplace toute la partie envoyée** : relire la vidéo, changer un champ, renvoyer le tout. Demande le scope `youtube.force-ssl`.
- Langue parlée : réglée par chaîne dans Connexions (`SocialAccount.videoLanguage`), déclarée à l'envoi. Non réglée = rien n'est déclaré, jamais une langue supposée (§47).
- Les miniatures de Shorts par l'API sont acceptées mais pas affichées : coupées (`YOUTUBE_SHORTS_THUMBNAIL_API`).

**Facebook** (§40)
- Une Page, jamais un profil. Vidéo verticale de 3 à 90 s = Reel ; autre vidéo = vidéo classique.
- `/me/accounts` peut être vide alors que la Page est accordée : repli par `debug_token`.
- **Ne jamais piloter facebook.com avec un navigateur automatisé** : le compte a déjà été bloqué.

**Médias** (§30, 36)
- Envoi direct navigateur → R2 par URL signée. Le Worker Cloudflare sert les fichiers, les pousse vers YouTube et importe les liens. Sans `MEDIA_WORKER_URL`, tout repasse par Render.
- L'import par lien n'accepte que des adresses publiques (`media-import/network-guard.ts`) : garder ce contrôle à chaque redirection.
- 9 Go par utilisateur (palier gratuit R2 : 10 Go). Un média jamais utilisé est supprimé après 30 jours ; les médias publiés selon le réglage de l'utilisateur.

## Connecteur Claude (§29, 31)

- `/api/mcp`, protégé par OAuth 2.1 (`src/lib/mcp/`). 17 outils dans `server.ts` ; les mêmes services que l'interface, jamais une deuxième logique.
- `save_draft` avec `post_id` : champ absent = inchangé, `null` / `false` / `[]` = retiré, valeur = posée. Un paramètre inconnu est refusé. `list_posts` et `list_media` renvoient `{ total, has_more, next_offset, … }`.
- Les heures entrent et sortent dans le fuseau de l'utilisateur (`AAAA-MM-JJTHH:mm`).
- Les accès se coupent dans Paramètres. Sites de retour autorisés : ceux de Claude, plus `MCP_REDIRECT_HOSTS`.
- `local-mcp/` envoie les fichiers du Mac, limités à quelques dossiers. Son accès est gardé dans le dossier personnel, hors du dépôt : ne jamais le lire ni l'afficher. Plusieurs programmes le partagent : tout renouvellement passe par le verrou de `client.mjs`. Envoi arrivé mais pas confirmé : `sm-upload.mjs --finish <media_id>`, sans renvoyer le fichier.

## Déploiement, en bref

- Un envoi sur `main` déploie sur Render ; `[skip render]` dans le message pour ne pas déployer (docs).
- `scripts/start.sh` met la base à jour, active la RLS, démarre. Si la base est plus récente que le code (retour en arrière), il démarre quand même ; si elle est injoignable, il s'arrête.
- **Le service tourne en continu, jour et nuit.** La seule chose qui l'empêche de s'endormir est la sonde UptimeRobot sur `/api/healthz` : **ne jamais la mettre en pause**, les posts partiraient en retard. L'ancienne « veille de nuit » (§21) n'existe plus.
- Le détail et les gestes de secours : [docs/exploitation.md](docs/exploitation.md).

## Variables

Toutes sont décrites dans [.env.example](.env.example).

- **Indispensables** : `DATABASE_URL`, `AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, `APP_URL`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.
- **Par réseau** : `META_APP_ID/SECRET` (Instagram), `FACEBOOK_APP_ID/SECRET` (+ `FACEBOOK_LOGIN_CONFIG_ID`), `TIKTOK_CLIENT_KEY/SECRET`, `GOOGLE_CLIENT_ID/SECRET`.
- **Facultatives** : `MEDIA_WORKER_URL`, `MEDIA_SIGNING_SECRET`, `MEDIA_PUSH_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `SIGNUP_CODE`, `MCP_REDIRECT_HOSTS`, `YOUTUBE_SHORTS_THUMBNAIL_API`, `DATABASE_CA_CERT`, `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
- Une nouvelle variable reste **facultative** : la production doit continuer sans elle.
