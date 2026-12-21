# Origine des composants et licences

Ce dépôt contient la recette de construction et les scripts de démarrage. Les contributions originales de Rust-France sont distribuées sous [licence MIT](LICENSE.md). Les composants tiers restent soumis à leurs propres licences.

## Portée de la licence MIT

Rust-France accorde également la licence MIT aux destinataires des contributions originales incluses dans l’image Linux amd64 suivante, y compris les scripts de la [révision de référence](https://github.com/rust-france/games/tree/16b770038155b9cd9c2a07c3b37ece10ebab3aee).

```text
ghcr.io/rust-france/games@sha256:0ac3eac4c4f4ebd3d8c36c1e81ee3b2498436115826453484d1de821f08d4409
```

Pour ces contributions, la licence MIT remplace la restriction d’usage interne figurant dans la notice historique embarquée dans cette image. Conservez le texte de la licence MIT et sa mention de copyright avec les copies ou parties substantielles de ce code. La licence de chaque composant tiers continue de s’appliquer.

Les [sources Debian correspondantes](https://github.com/rust-france/games/releases/tag/debian-sources-0ac3eac4c4f4) comprennent les versions des couches intermédiaires. Le tableau `SOURCES.tsv` de l’archive associe chaque paquet binaire à sa version source. Les [mentions npm](NOTICE.npm.txt) complètent les licences conservées dans les couches héritées.

## Scripts issus de l’environnement d’origine

| Composant | Origine et usage | Licence conservée |
| --- | --- | --- |
| ParkerVCP / Pelican Eggs | [Recette Rust et scripts](https://github.com/pelican-eggs/yolks/tree/10efc5dc634041daae3665f5f51b312bf0d2fd0c/games/rust). Notre `entrypoint.sh` reprend des éléments du script initial. L’image parente fournit le wrapper de console. | [MIT, Matthew Penner, 2020](LICENSE.upstream.md) |
| Docker Node | [Script d’entrée de l’image Node](https://github.com/nodejs/docker-node/blob/b88a487c8c7dc48b1990f1321fec1b15074b6387/22/bookworm-slim/docker-entrypoint.sh), fourni par l’image parente. | [MIT, Joyent, Inc. et contributeurs Node.js, 2015](LICENSE.docker-node.txt) |

Les deux notices sont reproduites sans modification. Les textes en amont sont ceux de [Pelican Eggs](https://github.com/pelican-eggs/yolks/blob/10efc5dc634041daae3665f5f51b312bf0d2fd0c/LICENSE.md) et de [docker-node](https://github.com/nodejs/docker-node/blob/b88a487c8c7dc48b1990f1321fec1b15074b6387/LICENSE).

## Ce que contient une reconstruction

- Le [Dockerfile](Dockerfile) fixe l’image parente par son empreinte. Les mentions ci-dessus et les conditions du projet sont copiées dans `/usr/share/doc/rust-france/`.
- La base contient notamment [Node.js](https://github.com/nodejs/node/blob/v22.23.5/LICENSE), [Yarn](https://github.com/yarnpkg/yarn/blob/v1.22.22/LICENSE) et [ws](https://github.com/websockets/ws/blob/8.23.0/LICENSE). Leurs textes et ceux des dépendances restent applicables. La licence du script Docker Node est distincte de celle du moteur Node.js.
- Les paquets Debian conservent leurs licences respectives. Voir `/usr/share/doc/<paquet>/copyright` et, pour le cache MIME conservé, `/opt/rust-france/shared-mime-info.copyright`. Les fichiers [debian12.lock](debian12.lock) et [debian12.sha256](debian12.sha256) décrivent les paquets ajoutés ou mis à niveau à la construction. Les couches héritées contiennent aussi des composants.
- Les binaires SteamCMD, Rust Dedicated Server, Oxide, son compilateur et les plugins des exploitants ne sont pas fournis dans ce dépôt. Les logiciels utilisés depuis le volume ou téléchargés au démarrage restent soumis à leurs conditions respectives.

## Avant de redistribuer une image

La construction décrite dans [BUILD.md](BUILD.md) est destinée à la vérification locale. Avant toute redistribution, examiner toutes les couches du lot retenu, conserver les mentions et organiser l’accès aux sources correspondantes pour les composants dont la licence l’exige. Voir les [indications de Debian sur la redistribution](https://www.debian.org/CD/vendors/legal). Les listes de paquets et leurs empreintes ne remplacent pas ces sources. Pour une autre construction, vérifiez que les sources correspondent aux versions effectivement distribuées.
