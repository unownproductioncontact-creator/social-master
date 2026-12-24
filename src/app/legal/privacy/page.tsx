export const metadata = { title: "Politique de confidentialité — Social Master" };

const CONTACT = "unownproduction.contact@gmail.com";

function Contact() {
  return <a href={`mailto:${CONTACT}`}>{CONTACT}</a>;
}

function External({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

export default function PrivacyPage() {
  return (
    <>
      <h1>Politique de confidentialité</h1>
      <p>Dernière mise à jour : 24 décembre 2026.</p>

      <p>
        Social Master (« le Service ») est un outil de planification de publications pour Instagram, TikTok, YouTube
        et les Pages Facebook, édité par MEA, société par actions simplifiée unipersonnelle (SASU), dont le siège est
        situé au 4 avenue Philippe de Girard, 93420 Villepinte, France — contact : <Contact />. Cette page décrit
        quelles données sont collectées, pourquoi, et comment elles sont protégées.
      </p>

      <h2>1. Données collectées</h2>
      <ul>
        <li>
          <strong>Compte Social Master</strong> : nom, adresse e-mail, fuseau horaire, mot de passe (haché, jamais
          stocké en clair).
        </li>
        <li>
          <strong>Comptes connectés</strong> (Instagram, TikTok, YouTube, Page Facebook) : identifiant du compte, nom,
          photo de profil, type de compte, autorisations accordées, et les jetons d’accès nécessaires pour agir en
          votre nom. Votre mot de passe sur ces réseaux n’est jamais demandé ni connu du Service.
        </li>
        <li>
          <strong>Contenus</strong> : images et vidéos que vous importez, légendes, hashtags, titres, dates de
          programmation, liens vers les publications.
        </li>
        <li>
          <strong>Statistiques Instagram</strong>, si vous l’autorisez : liste de vos publications Instagram (légende,
          date, lien) et leurs chiffres (vues, comptes touchés, mentions J’aime, commentaires, partages,
          enregistrements, durée de visionnage), ainsi que les vues et la portée du compte par jour. Aucun nom ni
          message d’abonné n’est lu.
        </li>
        <li>
          <strong>Journal technique</strong> : historique des publications et des erreurs, pour vous permettre de
          comprendre un échec.
        </li>
        <li>
          <strong>Navigateur</strong> : un cookie indispensable pour rester connecté (30 jours) et, le temps de relier un
          réseau, un cookie de sécurité (10 minutes). Vos derniers hashtags et horaires sont gardés dans votre
          navigateur, pas sur nos serveurs. Il n’y a ni publicité ni outil de mesure d’audience.
        </li>
      </ul>

      <h2>2. Utilisation des données</h2>
      <p>Ces données servent uniquement à faire fonctionner le Service pour vous :</p>
      <ul>
        <li>publier ou programmer vos contenus sur les comptes que vous avez connectés, aux dates choisies ;</li>
        <li>vous montrer l’état de vos publications et vos statistiques Instagram ;</li>
        <li>vous prévenir quand une publication échoue ou qu’un compte doit être reconnecté.</li>
      </ul>
      <p>
        Aucune donnée n’est vendue, louée ou partagée avec des tiers à des fins publicitaires ou commerciales, ni
        utilisée par le Service pour entraîner des modèles d’intelligence artificielle.
      </p>

      <h2>3. Jetons d’accès</h2>
      <p>
        Les jetons délivrés par Meta, TikTok et Google sont chiffrés (AES-256-GCM) avant d’être enregistrés. Ils ne
        sont déchiffrés que le temps d’un échange avec le réseau concerné, et ne sont jamais envoyés à votre
        navigateur. Déconnecter un compte depuis la page Connexions supprime aussitôt son jeton. Vous pouvez aussi
        retirer l’accès depuis les réglages de sécurité de chaque réseau.
      </p>

      <h2>4. YouTube et les données Google</h2>
      <p>
        La connexion YouTube utilise les services d’API YouTube. Avec votre accord, le Service lit le nom et l’image de
        votre chaîne ainsi que la liste et les réglages de ses vidéos, met en ligne les vidéos que vous programmez, et
        modifie ou supprime une vidéo uniquement quand vous le demandez (changer un titre, déplacer ou annuler une
        programmation).
      </p>
      <p>
        L’utilisation et le transfert, par Social Master, des informations reçues des API Google respectent la{" "}
        <External href="https://developers.google.com/terms/api-services-user-data-policy">
          politique de Google relative aux données utilisateur
        </External>
        , y compris ses exigences d’utilisation limitée. La{" "}
        <External href="https://policies.google.com/privacy">politique de confidentialité de Google</External>{" "}
        s’applique également. Vous pouvez retirer l’accès à tout moment dans les{" "}
        <External href="https://myaccount.google.com/permissions">autorisations de votre compte Google</External>.
      </p>

      <h2>5. Connecteur Claude</h2>
      <p>
        Vous pouvez relier Social Master à l’assistant Claude (Anthropic). Rien n’est relié sans que vous cliquiez sur
        « Autoriser ». Claude peut alors consulter et gérer vos publications, vos médias, vos statistiques Instagram et
        vos vidéos YouTube : les informations qu’il lit à votre demande sont transmises à Anthropic, dont la{" "}
        <External href="https://www.anthropic.com/legal/privacy">politique de confidentialité</External> s’applique.
        Cet accès se coupe à tout moment dans Paramètres.
      </p>

      <h2>6. Notifications Telegram</h2>
      <p>
        Quand elles sont configurées, les alertes (échec, brouillon TikTok déposé avec sa légende) passent par un robot
        Telegram et transitent donc par les serveurs de Telegram.
      </p>

      <h2>7. Hébergeurs</h2>
      <p>Les données sont traitées par ces prestataires techniques, pour le seul fonctionnement du Service :</p>
      <ul>
        <li>
          <strong>Render</strong> : exécution de l’application ;
        </li>
        <li>
          <strong>Supabase</strong> : base de données ;
        </li>
        <li>
          <strong>Cloudflare</strong> (R2 et Workers) : stockage et transfert des images et vidéos.
        </li>
      </ul>
      <p>
        Pour publier, vos contenus sont envoyés aux réseaux que vous avez choisis : Meta (Instagram, Facebook), TikTok
        et Google (YouTube). Ils suivent alors les règles de ces réseaux.
      </p>

      <h2>8. Conservation et suppression</h2>
      <ul>
        <li>Les données sont conservées tant que votre compte Social Master existe.</li>
        <li>
          Déconnecter un réseau supprime son jeton, ses statistiques et l’historique de ses publications dans Social
          Master. Les contenus déjà publiés restent sur le réseau.
        </li>
        <li>
          Un média jamais utilisé dans une publication est supprimé au bout de 30 jours. Vous pouvez aussi demander la
          suppression automatique des médias publiés, dans Paramètres.
        </li>
        <li>
          Pour faire supprimer votre compte et toutes ses données (comptes connectés, médias, publications,
          statistiques, historique), écrivez à <Contact />.
        </li>
      </ul>

      <h2>9. Sécurité</h2>
      <p>
        Mots de passe hachés (bcrypt), jetons chiffrés (AES-256-GCM), connexions chiffrées (HTTPS), accès aux données
        limité au propriétaire de chaque compte. Vous pouvez changer votre mot de passe et déconnecter vos autres
        appareils dans Paramètres.
      </p>

      <h2>10. Vos droits</h2>
      <p>
        Conformément au RGPD, vous disposez d’un droit d’accès, de rectification, d’effacement et de portabilité de vos
        données. Pour exercer ces droits, contactez <Contact />. Vous pouvez aussi saisir la CNIL (
        <External href="https://www.cnil.fr">cnil.fr</External>).
      </p>

      <h2>11. Contact</h2>
      <p>
        MEA — 4 avenue Philippe de Girard, 93420 Villepinte, France
        <br />
        <Contact />
      </p>
    </>
  );
}
