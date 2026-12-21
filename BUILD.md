# Construire une image locale de contrôle

Pour le contrôle des sources seules, utiliser Node.js 22 et une copie propre de ce dépôt. Pour construire, prévoir aussi Bash, les outils GNU, Docker avec BuildKit et un moteur local Linux amd64. Vérifier la référence du parent et disposer de ses couches localement avant la construction. Le Dockerfile fixe l’empreinte du parent. Les commandes suivantes ne publient aucune image.

## 1. Contrôler les sources

Vérifier la révision Git retenue auprès du responsable du projet. Depuis la racine de cette révision, contrôler les fichiers avec Bash. Le manifeste détecte des écarts de contenu. Son authenticité dépend de la révision choisie.

```bash
set -euo pipefail
sha256sum --strict -c SHA256SUMS
node verify.cjs
node --test startup.test.cjs
```

Le contrôle local rapproche les noms, versions et architectures des deux listes Debian et vérifie les fichiers de la révision. Tout élément supplémentaire à la racine, sauf `.git`, entraîne un refus. Le dossier `debs` est autorisé uniquement avec `--debs`. Conservez les sorties de test hors du dépôt.

Les tests utilisent des entrées simulées hors réseau, sans npm, SteamCMD, serveur ni plugin. Ils couvrent entre autres la reprise de Steam, le rejet de versions Oxide ambiguës, le cas sans plugin et l’attente d’un arrêt propre. Un essai réel du jeu reste nécessaire pour qualifier une image.

## 2. Préparer les paquets

Dans un environnement Debian 12 amd64 dédié à cette opération, utiliser les index Debian signés de Bookworm et de sécurité, avec i386 activé. Les 36 paquets ne sont pas stockés dans le dépôt. Prévoir un répertoire `debs` neuf. La commande suivante effectue des téléchargements depuis les dépôts configurés, sans installation sur l’hôte.

```bash
set -euo pipefail
mapfile -t pins < debian12.lock
test "${#pins[@]}" -eq 36
mkdir debs
(cd debs && apt-get download "${pins[@]}")
(cd debs && sha256sum --strict -c ../debian12.sha256)
```

Si une version a quitté les miroirs, utiliser un cache de paquets vérifié ou un instantané Debian signé qui la contient. Garder les noms exacts fournis par APT, y compris les caractères `%3a`. En cas de somme différente, interrompre la construction. Les noms et les empreintes des fichiers font foi indépendamment de leur ordre dans les listes.

## 3. Construire depuis les sources vérifiées

```bash
set -euo pipefail
sha256sum --strict --quiet -c SHA256SUMS
node verify.cjs --debs
test "$(find debs -mindepth 1 -printf x | wc -c)" -eq 36
test "$(find debs -maxdepth 1 -type f -name '*.deb' -printf x | wc -c)" -eq 36
(cd debs && sha256sum --strict --quiet -c ../debian12.sha256)
parent=$(awk '$1 == "FROM" { print $2 }' Dockerfile)
test "$(docker image inspect "$parent" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --pull=false --network=none .
```

Le réseau est désactivé pour les étapes RUN. Docker peut chercher la base si elle manque localement. Le contexte autorisé par `.dockerignore` se limite à la recette, aux sources d’exécution, aux notices et aux paquets contrôlés. Les paquets sont montés en lecture seule pendant la construction. La recette exige exactement les 36 paquets et le manifeste Debian prévu pour RC06, vérifie leurs empreintes, applique les mises à jour Debian, retire npm et libxml2, contrôle le cache MIME conservé et revient à l’utilisateur non privilégié.

Une reconstruction peut différer par ses dates et ses journaux de paquets. Seule la comparaison des empreintes permet d’identifier exactement une image. Tester toute reconstruction séparément avant utilisation.

La recette inclut les [mentions de licence](THIRD_PARTY.md) dans une couche supplémentaire. Les scripts exécutés sont ceux de RC06. L’image reconstruite a sa propre empreinte et doit être qualifiée séparément. Ne pas la publier automatiquement.

Les métadonnées OCI indiquent le dépôt source et une description de l’image. Elles ne déclenchent aucun envoi. Lors d’une éventuelle diffusion sur GHCR, contrôler séparément les droits hérités du dépôt et la visibilité du paquet. Voir la [documentation du registre GitHub](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

## Reproduire la recette de livraison privée RC06

Les deux ajustements utilisés lors de la livraison figurent ici directement dans le Dockerfile. Le dossier du contrôleur est créé en mode 0555 avant la copie des scripts. Le fichier [NOTICE.npm.txt](NOTICE.npm.txt) accompagne les quatre documents de licence. Cette recette ne déclenche aucun transfert. L’image déjà déposée reste identifiée par son manifeste `sha256:0ac3eac4c4f4ebd3d8c36c1e81ee3b2498436115826453484d1de821f08d4409`.
