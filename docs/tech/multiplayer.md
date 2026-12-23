# Multijoueur : serveur relais

Le sim reste hôte-autoritaire (design 04). Le **relais** (`server/`, binaire `xivsim-server`) ne fait que : créer des
sessions, y faire entrer des pairs, relayer des trames binaires hôte <-> invités sans les lire. Il ne garde aucun secret ni
aucune donnée ; son seul état est « code -> un hôte + des invités ». Il peut être réécrit tel quel sur un hébergement
gratuit (Durable Objects). Messages de session : postcard, inchangés (`crates/session/src/msg.rs`).

## Protocole du relais (version 1)

| Route | Rôle |
|---|---|
| `POST /sessions` | crée une session, répond `{"code":"K7M2QX4P"}` (8 caractères, alphabet sans 0 O 1 I L) ; sans hôte au bout de 120 s elle disparaît |
| `GET /sessions/{code}/ws?role=host\|guest&nick=NOM&v=1` | ouvre le WebSocket |
| `GET /health` | `ok` |

Refus avant l'upgrade (statut HTTP + corps = jeton) : `426 protocol_version` (v absent ou différent), `400 role_invalid`,
`400 nickname_missing` / `nickname_invalid` (2 à 20 caractères, lettres, chiffres, espace `-` `_` `.`), `404 session_not_found`,
`409 host_taken`, `409 host_absent` (invité avant l'hôte). Pseudo en double entre pairs : suffixe `NOM (2)`.

Trames, serveur -> pair, texte JSON : `{"t":"welcome","code","role","peer","nick","v"}` (première trame ; `peer` = 0 pour
l'hôte, 1.. pour les invités ; `nick` après suffixe), `{"t":"joined","peer","nick"}` et `{"t":"left","peer"}` (à l'hôte),
`{"t":"closed"}` (aux invités, puis fermeture : l'hôte est parti, la session est détruite).

Trames binaires : invité -> serveur = charge utile, remise à l'hôte en `[peer u32 LE][charge]` ; hôte -> serveur =
`[cible u32 LE][charge]` (cible `0xFFFFFFFF` = tous les invités), remise brute à l'invité. Hôte -> serveur texte
`{"t":"kick","peer":N}` renvoie un invité. Tout est fiable et ordonné (WebSocket).

Côté `crates/session` : `ws::WsTransport` (feature `ws`, natif uniquement, `tungstenite` non bloquant, sans thread)
implémente `Transport` : l'hôte voit les invités comme pairs 1.., un invité voit l'hôte comme pair 0. La vérification
des versions de pack (`Hello.packs`) passe par ce canal comme en mémoire.

## À la main, trois terminaux (depuis la racine du dépôt)

```powershell
$env:CARGO_TARGET_DIR = 'target-net'
cargo build -p xivsim-server -p xivsim-cli
```
1. Serveur : `target-net\debug\xivsim-server.exe` (écoute `127.0.0.1:8787` ; autre adresse en argument).
2. Hôte (affiche `SESSION <code>`, attend un invité, joue la mécanique avec des bots) :
   `target-net\debug\xivsim-cli.exe net-host packs\tea --base packs\common --nickname Hoster --phase p1 --mech protean_1`
3. Invité (remplacer `<code>`) :
   `target-net\debug\xivsim-cli.exe net-join <code> --nick Waju --pack packs\tea --base packs\common --seat T1 --move 1,0 --secs 8`

L'invité imprime son siège et sa position chaque seconde (elle change : l'hôte applique la commande). Sans `--seat` il
regarde seulement. Vérifié ainsi le 03/12 avec le pack de test `crates/cli/tests/fixtures/tea`.

Test automatique : `cargo test -p xivsim-server` (`server/tests/e2e.rs` : serveur en processus sur port libre, hôte et
invités sur 127.0.0.1, états qui avancent, déplacement appliqué, pseudo refusé / dédoublé, version refusée, hôte parti =
session fermée). Les sous-commandes `net-host` / `net-join` sont dans `crates/cli/src/netcmd.rs` (`host` existait déjà,
version mémoire).

## Deux fenêtres du sim (hôte + invité), depuis la racine du dépôt

```powershell
$env:CARGO_TARGET_DIR = 'target-net'; cargo build -p xivsim-server
$env:CARGO_TARGET_DIR = 'target-ui';  cargo build -p xivsim-app
target-net\debug\xivsim-server.exe                       # 127.0.0.1:8787
target-ui\debug\xivsim.exe --pack packs/tea --phase 1 --host --nick Hoster --seat r1 --server ws://127.0.0.1:8787
# le log de l'hôte dit « XIVSIM_NET host Hoster session CODE » (le code est aussi dans le panneau Encounter)
target-ui\debug\xivsim.exe --pack packs/tea --join CODE --nick Waju [--seat m1] --server ws://127.0.0.1:8787
```

Serveur par défaut du sim natif (`net::default_server`), par priorité : `--server` ; la variable d'environnement
`XIVSIM_DEFAULT_SERVER` au lancement ; la valeur figée dans le binaire à la compilation (même variable, lue par
`option_env!` ; `crates/app/build.rs` force la recompilation quand elle change ; `tools/build-web.ps1` et
`tools/build-macos.sh` chargent `.env`, voir `.env.example`) ; sinon `ws://127.0.0.1:8787`. Un réglage enregistré égal à
`ws://127.0.0.1:8787` (ou vide) compte comme « pas de choix » et laisse passer le défaut ci-dessus ; une autre adresse
saisie est respectée. Les scripts de `tools/multi` passent `--server` explicitement. Dans le navigateur, le défaut se
déduit de l'origine de la page (repli : la valeur ci-dessus).

Ou par l'écran d'accueil (`target-ui\debug\xivsim.exe`) : carte « Play together », pseudo (obligatoire, retenu dans les
réglages locaux), adresse du serveur (défaut : voir ci-dessus), **Héberger** (lance le combat choisi dans la carte de
gauche, siège compris) ou code + **Rejoindre**. Un échec (serveur injoignable, pseudo refusé, code inconnu, hôte absent...)
fait revenir à l'accueil avec la phrase d'erreur (`--mp-error TOKEN`, clés `ui-net-err-*`).

### Partager le code (panneau Encounter)

En session, sous la ligne « Session CODE », deux boutons : **Copier le code** et **Copier le lien d'invitation** (le
bouton affiche « Copié » 1,5 s). Presse-papiers : navigateur = `navigator.clipboard.writeText` (au clic) ; natif = outil de
la plateforme (`clip`, `pbcopy`, `wl-copy` puis `xclip`), échec silencieux si absent (`kit::field::set_clipboard_text`).
Lien (`net::invite_link`) : navigateur = origine + chemin de la page + `?pack=<archive de l'hôte>&join=CODE` (le `pack=` seulement
quand la page de l'hôte a été ouverte sur une archive `.xpk` de la même origine, `net::invite_pack_param` ; l'invité reçoit ainsi les
fichiers du jeu) (+ `&server=` si le relais n'est pas celui déduit de la page). Version des packs : la connexion compare l'id et la
version déclarée du pack et de `common` (`docs/tech/pack-format.md` §4), pas leur contenu ; le refus nomme le pack et les deux versions
(`ui-net-err-pack-version`). Navigateur : l'emplacement `?pack=` de la page reste celui de ce combat à chaque relance (changement de
combat, retour à l'accueil : `load::web_pack_locations`), l'archive déjà ouverte n'est pas relue (`xpk_remote::registered`) ; natif = `https://<hôte>/play/?join=CODE` pour un relais `wss://<hôte>` (`http://` pour `ws://`),
seulement si le relais est un nom d'hôte (pas d'IP, `localhost`, `.local`, ni `hôte:port` sans schéma) : sinon le bouton
lien est masqué. Côté invité, `?join=CODE` sans `nick` arrive à l'accueil avec le code prérempli et « pseudo requis » ;
le champ code de l'accueil accepte aussi un lien entier collé (`net::extract_code` : le paramètre `join=`).

Fonctionnement (`crates/app/src/game/net.rs`, `solo.rs`, `mod.rs`) : la fenêtre se connecte au relais sur un thread.
Hôte : `Solo::hosted` = `Host` + client local en mémoire + le `WsTransport` en transport distant (les invités arrivent en
cours de combat, sièges libres sur bots). Invité : `Solo::guest` = un `Client` seul, aucune simulation ; il construit ses
données statiques (`Static`) quand `run_config` arrive, puis affiche vue, VFX et HUD comme l'hôte. Siège : touche J
(`take_seat`) ou `--seat`. Pause / vitesse / retry : ignorés côté invité (et refusés par l'hôte). Le HUD « Encounter »
affiche `Session CODE · N connected` ; la liste d'équipe montre `P1 · pseudo` sur les sièges tenus par une personne.
Vérifié le 03/12 : hôte (R1) et invité (M1, `--auto-run`) sur la phase 1 de TEA, captures dans `captures/multi/`.

### Parcours vérifié de bout en bout, avec de vraies entrées (03/12)

`crates\app\tests\ui-scripts\run-multi.ps1` lance le relais, la fenêtre A et, quand A a écrit son code, la fenêtre B ;
chaque fenêtre rejoue son script (`--input-script`, voir `docs/tech/ui-recette.md`, parcours 8). Le code de session passe
de A à B par un fichier : `--session-code-file <fichier>` (hôte : écrit le code dès que le relais l'a donné ; l'accueil
transmet l'option au combat) et l'étape de script `textfile <fichier>` (tape le contenu du fichier dans le champ qui a
le focus). Ctrl+V colle aussi le presse-papier dans les champs de l'accueil (`kit/field.rs`, `clipboard_text` : outil
du système, pas de crate). Traces : `XIVSIM_NET view t=.. paused=.. host=.. peers=.. humans=[siège=(x,z)]` une fois par
seconde (position des sièges tenus par une personne, vue de la fenêtre qui trace), `XIVSIM_NET guest: Pause not sent`
(commande de temps refusée côté invité), `XIVSIM_NET session ended: Disconnected` (hôte parti).

| Étape | Résultat |
|-------|----------|
| Accueil A : pseudo `Hoster`, bascule « joueurs immortels », **Héberger** | OK : code dans `target-ui/session.code` et dans le panneau Encounter |
| Accueil B : pseudo `Waju`, code tapé depuis le fichier, **Rejoindre** | OK : `XIVSIM_NET guest Waju in session ..`, le combat de A avance chez B |
| B : PageDown, J | OK : `seat None -> Some(T1)` ; chez A la ligne MT devient `MT · Waju` + « immortal » |
| B : W maintenu 2 s | OK : B `move dir=(0,-1)`, la position de T1 passe de (99.9, 92.7) à (99.9, 80.3) **chez A et chez B** (trace) |
| Pause de A | OK : `paused=true` chez B (« Paused » dans son encart) |
| B tente de mettre en pause / de reprendre | OK : `guest: Pause not sent`, `guest: Resume not sent`, l'état ne change pas |
| A quitte | OK (défaut corrigé) : B revient à l'accueil avec « The host left the session. » (`mp-error host-left`) ; avant, B restait sur un combat figé avec un message de debug |

Défauts trouvés et corrigés pendant ce parcours : retour à l'accueil de l'invité quand l'hôte part (`back_home` dans
`game/mod.rs`) ; débrief invité : boutons Retry remplacés par « L'hôte relance la tentative » ; collage dans les
champs ; le panneau Enmity chevauchait l'encart Encounter dès qu'une session ajoute la ligne « Session CODE » (panneaux
Enmity et Timeline descendus de 18 px). Captures : `captures/multi/r2-*.png`.

Réglages de session : la pause (Échap), page Réglages, montre les bascules d'immortalité d'entraînement (R10 / R12) et
les options du pack pour la **prochaine tentative** ; l'hôte les envoie (`HostCtl::SetImmortalPlayers`,
`SetImmortalBots`, `SetOption { key, value }`, ce dernier ajouté ici, écrit `lobby.run.options`) et un invité les voit en
lecture seule (« Seul l'hôte change ces réglages »). Depuis l'accueil, elles partent à l'hôte par `--immortal-players`,
`--immortal-bots`, `--option id=on|off`.

## Robustesse de session, relais durci, web (04/12/2026)

- **Code** : 8 caractères (alphabet de 31 symboles sans 0 O 1 I L), tirés d'un générateur cryptographique ; le champ de
  l'accueil en accepte 8.
- **Refus** (jeton lisible dans l'interface, `ui-net-err-*` en fr et en); `429 rate_limited`, `503 server_full`, `409
  session_full`, `403 banned` s'ajoutent à la liste du protocole. Messages : expulsé, banni, session pleine, partie
  verrouillée, versions de protocole ou de pack différentes, connexion perdue, hôte parti.
- **Reconnexion** (couche session, le relais n'y est pour rien) : un invité coupé retente 8 fois (0,5 s, 1, 2, 3, 4, 5,
  5, 5) ; l'hôte a gardé son siège dans `departed`, et le `rejoin_token` du `Hello` le lui rend. Le HUD affiche
  « Reconnexion... », l'échec des 8 essais ramène à l'accueil avec `connection-lost`.
- **Interpolation** : le délai d'affichage de l'invité suit le temps d'aller-retour mesuré (`--net-delay MS` le fixe).
  Mesuré sur le lien simulé (75 ms par sens, 2 % de perte) : 16 ms fixe, 51 saccades ; 100 ms fixe, 36 ; adaptatif, 25
  (lien propre : 24).
- **Relais** (`server/` et `cloudflare/`, mêmes limites) : trame invité 256 Kio, hôte 8 Mio, 500 sessions, 16 pairs,
  inactivité 90 s (ping 30 s), débit de messages par pair, 20 créations par minute et par adresse, 30 échecs de code par
  minute, session sans hôte supprimée après 120 s, bannissement par adresse, rien du contenu n'est journalisé.
  Drapeaux de `xivsim-server` : `--trust-proxy --max-sessions --max-peers --create-per-min --join-fail-per-min`.
- **TLS** : le client natif parle `wss://` (rustls, racines webpki) ; `XIVSIM_TLS_CA=fichier.pem` ajoute une racine
  (relais de test). Le web utilise celui du navigateur. Collage : événement `paste` du navigateur (Ctrl+V) sur le
  champ du code.
- **Web** : `WsTransport` du navigateur (`ws_web.rs`) ; `index.html?join=CODE&nick=NOM&server=...`.
- **Cloudflare** : `cloudflare/`, voir `cloudflare.md`.

### Tests de bout en bout (commandes dans `COMMANDES.md`)

| Test | Preuve (04/12/2026) |
|---|---|
| hôte sans fenêtre + 7 invités simulés contre `server/` | `relay-e2e native`, 9 scénarios PASS ; journal de l'hôte identique au solo (821 lignes) |
| idem contre le relais Cloudflare local | `relay-e2e cloudflare`, 9 scénarios PASS |
| .exe hôte + invité web, puis l'inverse | `app-e2e exe-host-web-guest` et `web-host-exe-guest` PASS (le siège m1 bouge, vu des deux côtés) |
| coupure et retour d'un invité | `reconnect-cut` (4 invités, siège et pseudo gardés) ; .exe réel : `reconnect-real` |
| 150 ms et 2 % de perte | `link-150ms-2pct`, journal identique au solo |
| Worker (protocole, plafonds, bannissement, fichiers non publics) | `npm test` dans `cloudflare/`, 38 PASS |
| `wss://` | `net-sim` contre `wrangler dev` derrière un terminateur TLS local (`tools/multi/tlsproxy.mjs`), CA de test : PASS ; sans la CA : `UnknownIssuer` refusé |

La perte est simulée au niveau TCP (une perte = un blocage de retransmission), pas en paquets.

## Changer de combat dans la session (protocole de session 3, 04/12/2026)

Le menu pause de l'hôte (et du solo) a une page « Changer de combat / phase » qui reprend les sélecteurs de l'accueil
(combat, mode, phase, mécanique, point de départ, strat). Valider relance le combat pour tous : connexion, pseudo et siège
des joueurs gardés, sièges vides aux bots, choix de hasard remis aux défauts du nouveau point. Les invités n'ont pas de
bouton, seulement la ligne « seul l'hôte… ».

- Protocole : `PROTOCOL_VERSION` 2 -> 3 (un invité plus ancien reçoit le refus de version, en en/fr). Le relais ne change
  pas : il ne lit pas les messages de session (sa version, 1, est à part).
- Deux temps : `HostCtl::ChangeFight(RunRequest)` -> l'hôte passe en `SessionPhase::Loading` (rien ne tourne, pas de
  trames) et envoie `HostMsg::NewFight{id,pack,mode,strat,timeout_s}` ; chaque invité charge puis répond
  `ClientMsg::FightReady{change,packs}`. L'hôte lance dès que tous les invités assis sont prêts, sinon au bout de
  `FIGHT_LOAD_TIMEOUT_S` = 20 s.
- Un invité sans le pack, ou avec une autre version, reste connecté : fenêtre « pack manquant » avec seul bouton Quitter ;
  il est compté prêt (il garde un pilote bot), un ack tardif remet `pack_ok` à jour. Les paquets voisins sont cherchés
  dans le dossier frère du pack courant.
- Reconnexion / arrivée pendant un changement : l'invité reçoit le `NewFight` ou le `RunStarted` courant, jamais celui de la
  création (`FightKey` compare ce que la fenêtre a construit à ce que la session joue).
- Preuves : tests de `crates/session/tests/session.rs`, `solo.rs::change_tests` ; `net-sim --scenario change` et
  `relay-e2e.mjs native --only change` (hôte + 3 invités, p1 -> p3 puis packs/dsr, mêmes sièges, journal identique à un run
  lancé au point ; invité sans pack reste ; retour d'un invité trouve dsr). Ne pas utiliser `--speed 0` contre le relais
  (limite de débit par connexion, invités coupés) : vitesse 1.

## Évolution des messages : on n'ajoute qu'en fin, avec défaut (10/12/2026)

**Constat** (test `crates/session/tests/wire.rs`, trames figées de la 0.1.4) : postcard n'a ni nom de champ ni valeur par défaut ;
`#[serde(default)]` n'y fait rien (une structure est un tuple, un dernier élément absent est une erreur « fin de tampon », pas un
champ absent). Un ancien lecteur s'arrête après son dernier champ et ignore le reste de la trame : un hôte récent est lu par un
ancien client. L'inverse échouait : `RunStarted`, `Frame` et `FullState` d'un hôte 0.1.4 n'étaient plus décodés par le code courant
(`map_orders`, ajouté en dernier à `WorldView` et `ViewDelta`, manquait) ; un nouveau client sur un ancien hôte restait sans vue.
Les autres messages (une trame par variante de `ClientMsg`, `HostCtl`, `HostMsg`) passaient. Limite connue : les champs ajoutés avant la
0.1.4 (météo, options, immortels, `UseAction::target`...) sont au milieu de leur structure ou d'une liste ; un hôte antérieur à la
0.1.4 n'est pas lisible, la 0.1.4 (protocole 5, publiée) est la référence.

**Règle d'évolution** (valable pour tout ce qui passe le réseau en postcard) :
1. Un champ ne s'ajoute qu'à la FIN d'un message : dernier champ d'une variante, ou dernier champ de son dernier champ, etc.
   Jamais dans un élément de liste, d'option ou de tuple (il n'est jamais dernier dans la trame : un ancien lecteur le lirait de
   travers) ni au milieu : cela exige de monter `PROTOCOL_VERSION`.
2. Le champ porte `#[serde(default, deserialize_with = "xivsim_sim_core::serde_util::tail")]` : quand la trame finit où il devrait
   commencer, il prend `Default` (liste vide, `None`, `false`, 0). Aucun octet émis ne change.
3. Une variante ne s'ajoute qu'après les autres (les numéros de variante ne bougent pas ; une variante inconnue d'un ancien lecteur
   est un message ignoré : on ne l'envoie qu'à qui l'a annoncée, comme `Skin` avec `skin/1`).
4. Ne jamais retirer ni réordonner : le champ devenu inutile reste, avec sa valeur par défaut.

**Ce que les tests figent** (`wire.rs`) : (a) une trame par message de la dernière version publiée (table `ERA_*`, hex) ; le code
courant doit la lire (`era_frames_are_read_with_defaults` : même valeur, champs ajoutés à leur défaut), et chaque trame émise
aujourd'hui doit commencer par les octets de l'ancienne (`current_frames_extend_every_era_frame` : un champ ajouté au milieu, une
variante déplacée ou un champ sans défaut fait échouer l'un des deux) ; (b) les numéros des `RejectReason` et `ProtocolError` ; (c)
un `match` exhaustif sur chaque enum de message : une variante de plus ne compile pas tant qu'elle n'est pas dans les listes ;
(d) une trame tronquée au milieu d'une partie non finale reste refusée. À la sortie d'une version : figer ses trames
(`cargo test -p xivsim-session --test wire -- --ignored print_current_frames --nocapture`) AVANT de modifier un message, ajouter la
table à `ERAS`. Les champs ajoutés dans une liste (p. ex. `CommandKind::UseAction::target`, protocole 2) restent une rupture : version
montée.

**Poignée de main** : `Hello.protocol` est le premier champ de la première variante, donc lisible par toutes les versions
(`msg::peek_hello_protocol`) : un hôte qui ne décode pas un `Hello` d'un autre protocole répond `Reject(ProtocolMismatch)` (texte
`protocol-mismatch` en/fr/de/ja, déjà présent) et non « message invalide » ; un client dont la première réponse ne se décode pas
affiche la même cause (`host: 0`, inconnu). Un message ajouté en fin avec défaut ne monte pas la version ; un changement qui casse la
règle la monte, et l'hôte refuse l'ancien client avec ce texte.

## Infos de session et salon (protocole de session 5, non publié)

**Question** : « qu'est-ce que cette session ? » avec le seul code, avant de rejoindre. **Mécanisme retenu** : l'hôte publie, le
relais sert. L'hôte pousse au relais une trame texte `{"t":"info","info":{...}}` à la connexion puis à chaque changement
(`Host::publish_info` : au plus une fois par seconde, jamais si le JSON est identique ; les pings ne comptent pas) ; le relais
garde la dernière (objet JSON, 4096 octets au plus, `Limits::info_max` / `INFO_MAX`, le reste est ignoré) et la sert sur
`GET /sessions/{code}` : `{"code","v":1,"peers":N,"info":{...}|null}`. Refus : `404 session_not_found`, `409 host_absent`,
`429 rate_limited` (même fenêtre `JOIN_FAIL_PER_MIN` que les échecs de connexion, plus `INFO_PER_MIN` = 60 lectures par adresse
et par minute). Le relais ne lit pas le contenu. Pourquoi pas une connexion « observateur » : elle occuperait un pair, il
faudrait un rôle de plus dans les deux relais et une trame de salon dédiée côté hôte ; ici le relais ne gagne qu'un champ.
Contenu (`xivsim_session::SessionInfo`, `crates/session/src/info.rs`) : version du protocole et du programme, pack (id +
version déclarée) et base `common`, combat / phase / mécanique / point de départ / strat (ids), état (lobby, en cours, pause,
déplacement, changement de combat), verrouillée, capacité, personnes (pseudo, rôle hôte / admin / invité, siège) et les huit
sièges (vide / bot / humain). Rien au-delà de ce qu'un invité voit une fois dedans (ni adresse, ni ping, ni jeton).

**Coût sur le Worker hébergé** : une lecture = 1 requête Worker + 1 appel du registre + 1 appel de la salle (3 requêtes
facturées). L'écran de salon lit à l'ouverture puis 4 s après chaque réponse (20 s après un `rate_limited`), donc ~15 lectures
par minute et par invité qui regarde l'écran, soit ~45 requêtes facturées ; il s'arrête sur un code inconnu. Côté hôte :
un message WebSocket par changement (entrant, comptant comme un message de WebSocket hibernatable) et une écriture de stockage
de la salle quand le contenu change.

**Accueil par mode** (`ui/home.rs`) : Solo / Créer / Rejoindre en premier ; le bloc Combat ne s'affiche qu'en Solo et en Créer,
le bloc Session qu'en Créer et en Rejoindre, les réglages toujours. Dernier mode gardé dans `ui.json` (`home_mode`). Lancement :
`--host` / `?host` -> Créer, `--join` / `--code` / `?join=` -> Rejoindre, sinon le dernier mode. **Rejoindre** : pseudo, code
(ou lien collé), serveur, **Continuer** ouvre le salon (`ui/lobby.rs`). Avec `--join CODE --nick X` ensemble, le salon
s'ouvre tout seul ; `--direct` garde l'ancienne entrée directe dans le combat (scripts de `tools/multi`, tests).

**Salon** : participants (hôte / admin / invité / bots), combat, phase, mécanique, état ; choix du siège (libres ou tenus par
un bot, ou spectateur), pseudo modifiable, Rejoindre / Retour. Le bouton Rejoindre est grisé, avec la phrase dans la langue,
si : code inconnu, hôte absent, serveur injoignable, session pleine, verrouillée, version du protocole différente, pack absent
(« il te faut le pack X version V ») ou en autre version. Le pack est cherché comme à l'accueil (natif : dossiers de `packs/`
et archives `.xpk` découverts ; id + version déclarée du pack + version de sa base).

Dans le navigateur, l’accueil et le salon utilisent le même catalogue `/api/site`. Un code collé seul sélectionne la copie publique par défaut.
Le choix `packs=full|public` précise la préférence. Une invitation avec `pack=` garde l’archive de son combat sur la même origine.
Le lien « Jouer » et les invitations reçues à la racine ouvrent directement /play/. Le choix du combat et du rôle se fait dans le simulateur.
Un changement de combat reprend les adresses du catalogue local. Le relais n’annonce que des identifiants et des versions.
Sur un serveur de développement sans catalogue, les chemins de secours restent `/files/<id>.xpk` pour la version complète et `../packs/<id>` pour les dossiers publics.

Lorsque le salon s'ouvre par une invitation, l'arrivée du catalogue laisse le focus sur le bouton Retour.
La flèche gauche sélectionne Rejoindre une fois le pack prêt. La molette, le glissement tactile et la navigation au clavier
permettent de parcourir les deux panneaux dans les petites fenêtres.

Sur le web, le plan central indique les balises **au début de la phase annoncée**. Le nord est en haut.
La forme, le centre et la taille de l’arène viennent du pack de l’invité. Le plan applique la même succession de préréglages
que le combat, y compris le changement en P2 de DSR. Le relais ne transmet aucune image. Le plan disparaît si la fenêtre
est trop petite, si la phase de départ est indéterminée ou si le pack local est incompatible ou dépourvu de balises.
Le client natif conserve sa scène 3D.

Dans le combat, le surnom vient du salon et le contrôle humain ou automatique de la vue de simulation.
Ces deux informations peuvent arriver sur deux images successives. La liste Strike tient compte des deux lors d’une
entrée, d’une sortie ou d’un changement de siège. Le HUD FFXIV garde en mémoire la largeur du nom affiché jusqu'à
un changement de joueur, de classe, de niveau, d'échelle ou de langue. Quand la police arrive tard, il recalcule la troncature.

**Paramètres de la page de jeu** (`?clé=valeur`, = options `--clé valeur` du natif) :

| Paramètre | Effet |
|---|---|
| `join=CODE` | mode Rejoindre ; avec `nick`, ouvre le salon (sans `direct`) |
| `nick=PSEUDO` | pseudo (2 à 20 caractères) |
| `server=wss://hôte` | relais (défaut : l'origine de la page) |
| `seat=m1` (`mt` `ot` `h1` `h2` `m1` `m2` `r1` `r2`) | siège proposé dans le salon |
| `packs=full\|public` | variante des packs lus à côté de la page |
| `pack=<url .xpk>` | archive du combat de cette page. Le suffixe `-public.xpk` identifie la variante publique |
| `lang=fr` | langue (si aucune n'est enregistrée) |
| `host` (+ `phase=` ou `full-pull`) | héberger tout de suite ce combat ; seul : mode Créer à l'accueil |
| `direct` | `join` + `nick` entrent dans le combat sans salon (tests) |

Changement de combat (`ChangeFight`) pendant le salon : la lecture suivante donne le nouveau combat et le bouton se règle sur
son pack. Dans le combat : l'invité suit déjà (fenêtre reconstruite, `FightReady`), le pack d'un autre combat est cherché
à côté du courant (natif) ou selon `packs=` (navigateur).

## Reste à faire

- Interface d'expulsion pour l'hôte (la commande `HostCtl::Kick` et le bannissement du relais marchent, éprouvés par
  `net-sim` ; aucune liste de joueurs dans l'interface n'existe encore, ni pour les sièges).
- Bouton « Coller » (le Ctrl+V du navigateur marche ; `web_paste::request` lit l'API Clipboard mais n'est pas branché).
- Liste de sessions publiques / appariement dans l'accueil : le Worker sait créer une session publique
  (`public=1&title=`) et la lister (`GET /sessions`), le relais natif non, aucune interface.
- Un invité qui arrive avant que l'hôte ait fini de charger n'a pas d'événements de la première image (VFX déjà en
  cours reconstruits à la vue suivante).
- Mesures sur le vrai Cloudflare (latence, coût en requêtes Durable Objects) : seul `wrangler dev` a servi.
- WebRTC pair-à-pair éventuel.
