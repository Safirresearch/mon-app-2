# Mes BD

Lecteur de bandes dessinées **CBZ** qui marche sur téléphone et ordinateur, **même hors ligne**.

- Ajoute un `.cbz` (bouton « + Ajouter », ou glisser-déposer sur PC) → il apparaît dans la bibliothèque avec sa couverture.
- Clique dessus : lecture en **scroll vertical continu**, comme une longue page.
- « Dernières lectures » en haut, avec barre de progression ; la lecture reprend là où tu t'étais arrêté.
- Curseur de pages en bas, flèches ←/→ au clavier, bouton « ↔ » pour changer la largeur des pages.

## Cloud privé (lire PC éteint)
Voir `worker/LISEZ-MOI.md` : tu ajoutes tes CBZ depuis le PC, ils sont stockés dans ton propre espace Cloudflare R2
(protégé par un mot de passe) et le téléphone les lit page par page, sans les télécharger. Sans cloud configuré,
l'app garde tout en local sur chaque appareil.

## Vie privée
Les BD sont stockées **dans le navigateur de l'appareil** (IndexedDB) et ne sont jamais envoyées sur internet.
Le site lui-même ne contient aucune BD. Conséquence : la bibliothèque est propre à chaque appareil
(il faut ajouter les CBZ sur le téléphone ET sur le PC).

## Installation
Ouvre le lien GitHub Pages une fois avec internet, puis « Ajouter à l'écran d'accueil » (iPhone : Partager → Sur l'écran d'accueil).

## Limites
- Formats : `.cbz` / `.zip` uniquement (pas `.cbr`/RAR : à convertir en CBZ).
- Navigateur récent requis (Safari 16.4+, Chrome/Firefox récents).
