# Social Master

Planificateur de publications pour Instagram, TikTok, YouTube et les Pages Facebook : on importe une image ou une vidéo, on écrit la légende, on choisit l'heure, l'app publie. Elle se pilote aussi depuis Claude, grâce à un connecteur MCP.

Projet personnel, en français, ouvert sur invitation.

## Ce que fait l'app

- **Instagram** : Reels (couverture, collaborateurs, Reels d'essai), images, carrousels, Stories, statistiques.
- **TikTok** : vidéos et photos déposées en brouillon dans l'app TikTok, à l'heure prévue.
- **YouTube** : Shorts et vidéos, programmés directement chez YouTube.
- **Page Facebook** : Reels, vidéos, photos.
- Calendrier, publication en masse, médiathèque, historique, alertes Telegram.

## Technique

Next.js 16, React 19, Prisma 7 et Postgres, pg-boss, Cloudflare R2 et Workers, hébergement Render.

## Lancer en local

Il faut Node 22.12 ou plus (24 conseillé).

```bash
npm install
cp .env.example .env     # remplir au moins AUTH_SECRET et TOKEN_ENCRYPTION_KEY, APP_URL="http://localhost:3000"
npx prisma dev -d        # base locale ; mettre l'adresse affichée (postgres://…) dans DATABASE_URL
npx prisma db push
npm run dev              # http://localhost:3000
```

Les clés des réseaux ne sont utiles que pour connecter un vrai compte.

```bash
npx tsc --noEmit         # types
npm test                 # tests (arrêter « npm run dev » avant)
```

## Documentation

- [CLAUDE.md](CLAUDE.md) : règles, architecture et pièges, à lire avant de modifier le code.
- [docs/exploitation.md](docs/exploitation.md) : déploiement, retour en arrière, sauvegarde, changement de clé.
- [docs/historique.md](docs/historique.md) : le récit détaillé des choix. « CLAUDE.md §NN » dans le code renvoie à ce fichier.
