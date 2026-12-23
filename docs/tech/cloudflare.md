# Cloudflare : relais, site web et fichiers privés

## Site commun

Le Worker `xivsim` sert les pages publiques et propose la connexion en haut à droite.
Les visiteurs voient les liens GitHub Releases. Le cookie du site active le catalogue privé
et les téléchargements R2. La déconnexion rétablit la vue publique.

Dans `cloudflare/`, lancer `npm run stage:shared`, puis `npm run check:shared`. La prévisualisation
locale se lance avec `npm run dev:shared` et requiert un `SITE_PASSWORD` local. La commande
`npm run deploy:shared` cible le Worker existant. Les trois commandes Wrangler utilisent
`wrangler.toml`, le dossier `shared-site/` et `SITE_PROFILE=shared`.

Après connexion, Jouer lit le manifeste privé et charge le WASM depuis R2, même si GitHub
est indisponible. Vérifier que le fichier `xivsim.js` des deux builds est identique avant
de les déployer ensemble. Hors connexion, Jouer utilise exclusivement `xivsim_bg.wasm.gz`
de la release GitHub du simulateur. La préparation enregistre la taille et le SHA-256 dans
`play/pkg/wasm-release.json`. Il reste hors du dossier déployé. Le Worker vérifie les octets
reçus de GitHub et répond 404 tant que la release manque. Le partage d’apparences emploie
un cache SQLite par session, y compris pour les clients natifs.

## Variante publique indépendante

Le Worker `xivsim-public` utilise `wrangler.public.toml` et le dossier `public-site/`. Il ne possède aucune
liaison R2. Le site et les sessions sont accessibles sans mot de passe. Le partage d’apparences nécessite un
secret `SKIN_SECRET` propre à ce Worker. Sans ce secret, les sessions restent disponibles avec les personnages
par défaut. Chaque session publique dispose d’un cache SQLite de 128 Mio, effacé après une heure sans demande.
Les deux profils attendent qu’un autre joueur de la session signale une empreinte manquante avant d’autoriser
son dépôt. Sur le profil privé, les fichiers déjà en cache restent disponibles.

Les liens de téléchargement des deux vues publiques sont définis dans `src/public-releases.json`.
Les boutons utilisent le tag et le nom du fichier pour télécharger directement depuis GitHub.
Les liens secondaires ouvrent la page de chaque version. Vérifier les fichiers publiés avant
de passer `pending` à `false` pour retirer le message signalant les liens provisoires.

Depuis `cloudflare/`, après avoir généré les données du site, le module web compressé et les manifestes des packs,
exécuter `npm run stage:public`, puis `npm run check:public` pour vérifier la préparation sans publier.
`npm run dev:public` sert ce profil en local. `npm run deploy:public` publie uniquement le Worker public.
La configuration privée `wrangler.toml` conserve le verrou, les fichiers de livraison et son propre dossier `public/`.

> **Dépassé en partie (05/12/2026)** : la porte `/private/*` (jeton `PRIVATE_TOKEN`, fichiers détachés), le bucket
> `xivsim-web` et les scripts `upload-private` / `upload-wasm` sont retirés. Le Worker actuel (verrou par cookie,
> URL signées R2, manifeste, relais FF Logs) et les étapes à jour sont dans `deploy-plan.md`. Le protocole du relais
> ci-dessous reste valable.

Tout est dans `cloudflare/` ; rien n'est déployé par un script du dépôt. Un seul Worker fait : le relais de session
(même protocole que `server/`, voir `multiplayer.md`), l'hébergement statique de la version web, la porte gardée vers les
fichiers du jeu. Testé en local avec `wrangler dev` (rien ne sort de la machine).

## Vérifier les mises à jour

`GET /api/check-update?version=0.1.10&lang=fr` indique si une version plus récente est disponible. La réponse contient `update` (booléen), `latest` (versions par composant) et `changes` (versions plus récentes, de la plus récente à la plus ancienne). Chaque note contient `id`, `version` et le texte traduit `text`. À jour, le client reçoit `update: false` et `changes: []`. Sans version installée, la page Téléchargements récupère tout l’historique disponible depuis la v0.1.9.

- `version` désigne la livraison du simulateur Windows, Linux et Web, avec ses packs intégrés. Le préfixe `v` est facultatif. Les versions historiques suivent l’ordre `0.1.9 < 0.1.9a < 0.1.10`.
- `dsr`, `tea`, `dsr-audio`, `tea-audio` et `chara` désignent les versions des packs installés séparément. Un paramètre de pack remplace le critère de livraison pour ce seul pack. Sans `version`, seuls les packs demandés sont comparés. Les packs complets et légers d’un combat partagent le même numéro. Jusqu’à la v0.1.11, plusieurs livraisons portaient le numéro de pack 0.1.0. Utiliser la version du simulateur pour distinguer ces livraisons.
- `lang` accepte `en` (par défaut), `fr`, `de` et `ja`. Les paramètres invalides ou répétés donnent HTTP 400. La route publique accepte GET et HEAD sans cookie et ne fournit aucun fichier, lien de téléchargement ni identifiant de stockage.

Maintenir `cloudflare/src/changelog.json` dans les quatre langues, dernière livraison en tête. Le Worker lit la liste intégrée, bornée par `XIVSIM_RELEASE_TAG`, sans lecture de R2. La vérification `check-release-binaries.mjs --previous-manifest` compare le journal au manifeste livré et exige une note par composant modifié. La prévisualisation Python lit la même liste locale.

## Ce que contient le Worker

| Élément | Fichier | Rôle |
|---|---|---|
| Relais | `src/index.js`, `src/room.js` | un Durable Object `Room` par session (WebSockets hibernables), jeton de reprise inutile côté relais (la reconnexion est faite par la couche session) |
| Registre | `src/registry.js` | un Durable Object `Registry` unique : plafond de sessions, débit de création, limite des essais de code, liste publique (`public=1&title=` à la création, `GET /sessions`) |
| Site | `public/` (rempli par `npm run stage`) | page web, JS, parties **publiques** des packs (logique, manifestes, index) |
| wasm | R2 `xivsim-web` | 46 Mo > 25 MiB, limite d'un fichier statique : servi par le Worker depuis R2, gzip (16 Mo) |
| Fichiers du jeu | R2 `xivsim-private` | `/private/packs/<pack>/game/...` et `players/...`, jamais publics |

Les fichiers du jeu et les exports de personnages ne sont **jamais** dans `public/` : `scripts/stage-web.mjs` refuse de
continuer si un tel fichier s'y trouve (`npm run stage:check`). Sans le secret `PRIVATE_TOKEN`, `/private/*` répond 503 ;
avec lui, il faut `Authorization: Bearer <jeton>`.

Réglages (`[vars]` de `wrangler.toml`, mêmes noms que les drapeaux de `xivsim-server`) : `MAX_SESSIONS` 500,
`MAX_PEERS` 16, `GUEST_FRAME` 256 Kio, `HOST_FRAME` 8 Mio, `CREATE_PER_MIN` 20, `JOIN_FAIL_PER_MIN` 30,
`IDLE_SESSION_S` 600.

## Ce que tu dois faire pour publier (dans l'ordre)

Prérequis : Node 22, le dépôt, les fichiers du jeu dans `packs/*/game` (déjà là), le build web fait
(`tools\build-web.ps1 -Manifests`, qui écrit `web/pkg/xivsim_bg.wasm.gz`).

1. **Compte** : crée un compte Cloudflare (gratuit) sur dash.cloudflare.com. Active R2 (Storage & databases > R2 ; il
   demande une carte, la formule gratuite suffit : 10 Go, sans frais de sortie).
2. **Dépendances** : `cd cloudflare` puis `npm install`.
3. **Connexion** : `npx wrangler login` (une fenêtre de navigateur s'ouvre ; tu acceptes).
4. **Buckets** :
   `npx wrangler r2 bucket create xivsim-web` et `npx wrangler r2 bucket create xivsim-private`.
5. **Secret des fichiers du jeu** : choisis un long jeton aléatoire et lance `npx wrangler secret put PRIVATE_TOKEN`
   (le jeton est demandé en saisie ; garde-le). Premier déploiement : il faut que le Worker existe, donc fais l'étape 8
   une première fois si wrangler le demande, puis reviens ici.
6. **Site** : `npm run stage` (copie la page et la partie publique des packs dans `public/`), puis
   `npm run upload-wasm` (envoie le wasm gzip dans `xivsim-web`).
7. **Fichiers du jeu** : `npm run upload-private:dry` pour voir ce qui part (nombre, taille), puis
   `npm run upload-private`. C'est lent (un `wrangler r2 object put` par fichier, reprise possible grâce à
   `.private-uploaded.json`). Plus vite : crée une clé API R2 (dashboard > R2 > Manage API tokens) et synchronise avec
   rclone `packs/<pack>/game` -> `xivsim-private/<pack>/game`, mêmes clés (clé = chemin sous `packs/`).
8. **Déploiement** : `npm run deploy`. wrangler affiche l'adresse `https://xivsim.<ton-sous-domaine>.workers.dev`.
9. **Premier accès au jeu** : ouvre `https://<adresse>/web/index.html#token=<ton jeton>` une fois sur chaque appareil ;
   le jeton passe dans le fragment (jamais envoyé au serveur), est gardé dans `localStorage` puis retiré de l'adresse.
   Pour inviter quelqu'un : `https://<adresse>/web/index.html?join=<CODE>&nick=<pseudo>` (il a aussi besoin du jeton).
10. **Domaine personnalisé (facultatif)** : le domaine doit être dans ton compte Cloudflare (dashboard > Websites >
    Add a site, puis change les serveurs de noms chez ton registrar). Ensuite dashboard > Workers & Pages > xivsim >
    Settings > Domains & Routes > Add > Custom domain, ou ajoute dans `wrangler.toml` :
    `routes = [{ pattern = "xivsim.exemple.com", custom_domain = true }]` puis `npm run deploy`.
11. **Client .exe sur le relais hébergé** : `xivsim.exe --host --server wss://<adresse>` ou, pour un invité,
    `--join CODE --nick Pseudo --server wss://<adresse>`. Dans l'accueil, le champ serveur prend la même adresse.

À refaire quand le programme change : `tools\build-web.ps1`, puis `npm run stage`, `npm run upload-wasm`,
`npm run deploy`. Quand un fichier du jeu change : `npm run upload-private`.

## Limites de la formule gratuite (à savoir)

- Durable Objects : 100 000 requêtes par jour et 13 000 Go-s de durée. Un WebSocket hibernable compte une requête par
  tranche de 20 messages entrants ; l'hôte envoie beaucoup de trames. À huit joueurs, compte plusieurs dizaines de
  milliers de requêtes par heure : le gratuit permet quelques séances par jour, pas plus. Le plan Workers payant (5 $ par
  mois) lève ce plafond. Rien n'a été mesuré sur le vrai Cloudflare, seulement `wrangler dev`.
- Workers : 100 000 requêtes par jour (la page et les petits fichiers comptent ; les fichiers du jeu par R2 aussi).
- Les fichiers statiques gratuits ne comptent pas dans ce plafond, mais les routes `run_worker_first` oui.
- Aucun contenu de jeu n'est journalisé ; le relais ne lit pas les trames.

## Tester sans publier

| Commande (dossier `cloudflare/`) | Effet |
|---|---|
| `npm run dev` | `wrangler dev` sur `127.0.0.1:8787`, état local (miniflare) |
| `npm run dev:https` | idem en `https://` / `wss://` avec un certificat local de wrangler (pour tester TLS, voir `XIVSIM_TLS_CA` dans `multiplayer.md`) |
| `npm run stage:check` | vérifie qu'aucun fichier du jeu n'irait dans `public/` |
| `npm run check` | `wrangler deploy --dry-run` : le Worker compile, liaisons correctes |
| `npm test` | 38 vérifications contre deux `wrangler dev` (protocole, plafonds, bannissement, trames, fichiers statiques non publics, porte privée 401/404/200, porte du wasm) |

Pour le client : `XIVSIM_RELAY=127.0.0.1:8787` fait passer `cargo test -p xivsim-server` (e2e) par ce relais, et
`node tools/multi/relay-e2e.mjs cloudflare` joue les scénarios complets (voir `COMMANDES.md`).
