#!/bin/sh
# Démarrage en production : met la base à jour, puis lance l'app.
#
# Retour à une ancienne version : son schéma connaît moins de colonnes que la base, et `prisma db push`
# refuse alors de les supprimer. Ce refus est voulu (rien n'est perdu) et ne doit pas empêcher l'app de
# démarrer : une colonne en trop ne la gêne pas. Toute autre erreur (base injoignable…) arrête tout.
if out=$(npx prisma db push 2>&1); then
  echo "$out"
else
  echo "$out"
  case "$out" in
    *accept-data-loss*)
      echo "⚠️  La base est plus récente que cette version de l'app : schéma laissé tel quel, démarrage normal." ;;
    *) exit 1 ;;
  esac
fi
npx prisma db execute --file prisma/enable-rls.sql || exit 1
# exec : l'app reçoit directement le signal d'arrêt de Render (arrêt propre du worker).
exec node node_modules/next/dist/bin/next start
