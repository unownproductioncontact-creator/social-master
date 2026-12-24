import { unstable_rethrow } from "next/navigation";

/**
 * Message quand une action serveur n'a pas répondu (réseau coupé, service redémarré). Sans ce filet,
 * l'erreur remplace toute la page et la saisie est perdue. L'action a PEUT-ÊTRE abouti : on le dit.
 */
export function noAnswerMessage(err: unknown, advice = "Vérifiez dans l’historique avant de recommencer."): string {
  unstable_rethrow(err); // redirection demandée par le serveur (session expirée…), pas une erreur
  return `Pas de réponse du serveur : la connexion a peut-être été coupée. ${advice}`;
}
