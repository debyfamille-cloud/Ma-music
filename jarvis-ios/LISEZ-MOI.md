# Jarvis pour iPhone

L'appli affiche Jarvis (la même page que le site) avec en plus :

- la **reconnaissance vocale de l'iPhone** (plus stable que celle de Safari) ;
- l'**écoute en arrière-plan** : quand tu es dans une autre appli, dis « Jarvis » (ou « Jarvis, quelle heure est-il ? »).
  Il répond à voix haute aux questions, lance les minuteurs, et t'envoie une notification pour le reste (musique, appels, photos…) ;
- **« Dis Siri, Jarvis »** : Siri demande ce que tu veux, et Jarvis s'en occupe, sans toucher l'écran.

À activer dans Jarvis → Réglages → « Écouter même quand je suis dans une autre appli ».

## Installer (depuis un PC Windows)

1. Télécharge **Jarvis.ipa** : https://github.com/debyfamille-cloud/Ma-music/releases/tag/jarvis-ios
2. Installe **Sideloadly** (sideloadly.io) ou **AltStore** (altstore.io) sur le PC, et **iTunes** (version du site d'Apple, pas du Microsoft Store).
3. Branche l'iPhone en USB, ouvre Sideloadly, glisse Jarvis.ipa, mets ton identifiant Apple, clique Start.
   (Ton mot de passe ne va qu'à Apple. Ne le donne jamais à personne d'autre.)
4. Sur l'iPhone : Réglages → Général → VPN et gestion de l'appareil → ton identifiant → Faire confiance.
   Et Réglages → Confidentialité et sécurité → Mode développeur → activer (l'iPhone redémarre).

Avec un compte Apple gratuit, l'appli marche 7 jours : il suffit de la réinstaller (AltStore peut le faire tout seul).

La fabrication est automatique (GitHub Actions, sur un Mac de GitHub) à chaque changement du dossier `jarvis-ios`.
