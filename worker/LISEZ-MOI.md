# Mettre en place ton cloud privé (≈ 10 minutes, une seule fois)

But : que tes BD soient stockées en ligne et que ton téléphone les lise **PC éteint**, sans rien télécharger en entier.
Tout se fait dans le tableau de bord Cloudflare, sans ligne de commande.

**Coût :** gratuit jusqu'à 10 Go de BD. Au-delà : environ 0,015 $ par Go et par mois (100 Go ≈ 1,50 $/mois).
Cloudflare demande une carte bancaire pour activer R2, mais ne débite rien tant que tu restes sous 10 Go.

1. Crée un compte gratuit sur <https://dash.cloudflare.com>.
2. Menu **R2 Object Storage** → active R2 → **Create bucket** → nom : `mes-bd`.
3. Menu **Workers & Pages** → **Create** → **Hello World** → nom : `mes-bd` → **Deploy**.
   Puis **Edit code** : supprime tout, colle le contenu du fichier `worker/worker.js` de ce dépôt, clique **Deploy**.
4. Dans ce Worker → **Settings** :
   - **Bindings** → **Add** → **R2 bucket** → nom de variable : `BUCKET`, bucket : `mes-bd`.
   - **Variables and Secrets** → **Add** → type **Secret**, nom : `PASSWORD`, valeur : un long mot de passe (20 caractères ou plus). C'est lui qui protège tes BD.
5. Copie l'adresse du Worker (`https://mes-bd.xxxx.workers.dev`).
6. Dans l'app, sur le PC : bouton **⚙** → colle l'adresse et le mot de passe → **Tester et enregistrer**.
7. Toujours dans **⚙** : **Copier le lien pour configurer le téléphone**, envoie-le-toi et ouvre-le sur le téléphone. Terminé.

Ensuite, sur le PC, « + Ajouter » envoie les CBZ dans le cloud ; ils apparaissent sur tous tes appareils.
