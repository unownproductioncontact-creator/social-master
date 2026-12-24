export const metadata = { title: "Conditions d'utilisation — Social Master" };

const CONTACT = "unownproduction.contact@gmail.com";

export default function TermsPage() {
  return (
    <>
      <h1>Conditions d’utilisation</h1>
      <p>Dernière mise à jour : 24 décembre 2026.</p>

      <p>
        Social Master (« le Service ») est un outil de planification de publications pour Instagram, TikTok, YouTube
        et les Pages Facebook, édité par MEA, société par actions simplifiée unipersonnelle (SASU), dont le siège est
        situé au 4 avenue Philippe de Girard, 93420 Villepinte, France — contact :{" "}
        <a href={`mailto:${CONTACT}`}>{CONTACT}</a>. En utilisant le Service, vous acceptez les présentes conditions.
      </p>

      <h2>1. Description du service</h2>
      <p>
        Le Service permet de connecter des comptes Instagram professionnels, des comptes TikTok, des chaînes YouTube et
        une Page Facebook, d’importer des médias, de préparer des publications (légende, hashtags, titre) et de les
        programmer via les API officielles de Meta, TikTok et Google. Il affiche aussi vos statistiques Instagram et
        peut être piloté depuis l’assistant Claude, si vous l’y autorisez.
      </p>

      <h2>2. Compte utilisateur</h2>
      <p>
        La création de compte se fait sur invitation et est gratuite. Vous êtes responsable de la confidentialité de
        vos identifiants et de toute activité effectuée depuis votre compte. Vous devez fournir des informations
        exactes lors de la création de votre compte.
      </p>

      <h2>3. Utilisation acceptable</h2>
      <p>
        Vous vous engagez à respecter les conditions d’utilisation d’Instagram et de Facebook (Meta), de TikTok et de
        YouTube, et à ne publier que des contenus dont vous détenez les droits ou l’autorisation de diffusion. En
        utilisant le Service avec YouTube, vous acceptez les{" "}
        <a href="https://www.youtube.com/t/terms" target="_blank" rel="noreferrer">
          conditions d’utilisation de YouTube
        </a>
        . Le Service ne doit pas être utilisé pour publier du contenu illégal, trompeur ou portant atteinte aux droits
        de tiers.
      </p>

      <h2>4. Dépendance aux plateformes tierces</h2>
      <p>
        Le Service repose sur les API publiques de Meta, TikTok et Google, dont la disponibilité, les fonctionnalités et
        les limites (nombre de publications, formats acceptés, modes de publication) évoluent indépendamment de notre
        volonté. Nous ne pouvons garantir la publication d’un contenu si la plateforme refuse la demande, applique une
        limite ou modifie son API sans préavis. Les publications TikTok sont déposées en brouillon dans votre
        application TikTok, où vous les terminez et les publiez vous-même.
      </p>

      <h2>5. Limitation de responsabilité</h2>
      <p>
        Le Service est fourni « en l’état ». Nous ne pouvons être tenus responsables des pertes résultant d’un échec de
        publication, d’une suspension de compte par une plateforme, ou d’une interruption du Service.
      </p>

      <h2>6. Résiliation</h2>
      <p>
        Vous pouvez déconnecter vos réseaux à tout moment depuis la page Connexions, et demander la suppression de votre
        compte et de toutes vos données en écrivant à <a href={`mailto:${CONTACT}`}>{CONTACT}</a> (voir la{" "}
        <a href="/legal/privacy">politique de confidentialité</a>). Nous nous réservons le droit de suspendre un compte
        en cas d’utilisation contraire aux présentes conditions.
      </p>

      <h2>7. Contact</h2>
      <p>
        MEA — 4 avenue Philippe de Girard, 93420 Villepinte, France
        <br />
        <a href={`mailto:${CONTACT}`}>{CONTACT}</a>
      </p>
    </>
  );
}
