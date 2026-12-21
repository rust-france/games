# Construire une image locale de contrôle

Utiliser un dossier neuf, Docker avec BuildKit et un moteur local Linux amd64. Vérifier la référence du parent et disposer de ses couches localement avant la construction. Le Dockerfile fixe l’empreinte du parent. Les commandes suivantes ne publient aucune image.

## 1. Contrôler les sources

Vérifier la révision Git retenue auprès du responsable du projet. Depuis la racine de cette révision, contrôler les fichiers avec Bash. Le manifeste détecte des écarts de contenu. Son authenticité dépend de la révision choisie.

```bash
sha256sum --strict -c SHA256SUMS
```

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
test "$(find debs -mindepth 1 -printf x | wc -c)" -eq 36
test "$(find debs -maxdepth 1 -type f -name '*.deb' -printf x | wc -c)" -eq 36
(cd debs && sha256sum --strict --quiet -c ../debian12.sha256)
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --pull=false --network=none .
```

Le réseau est désactivé pour les étapes RUN. Docker peut chercher la base si elle manque localement. Le contexte autorisé par `.dockerignore` se limite à la recette, aux sources d’exécution, aux notices et aux paquets contrôlés. Les paquets sont montés en lecture seule pendant la construction. La recette vérifie leurs empreintes, applique les mises à jour Debian, retire npm et libxml2, contrôle le cache MIME conservé et revient à l’utilisateur non privilégié.

Une reconstruction peut différer par ses dates et ses journaux de paquets. Seule la comparaison des empreintes permet d’identifier exactement une image. Tester toute reconstruction séparément avant utilisation.

La recette inclut les [mentions de licence](THIRD_PARTY.md) dans une couche supplémentaire. Les scripts exécutés sont ceux de RC06. L’image reconstruite a sa propre empreinte et doit être qualifiée séparément. Ne pas la publier automatiquement.
