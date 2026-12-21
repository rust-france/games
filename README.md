# Rust-France Docker

**Serveurs Rust sous Ptérodactyl** · Linux amd64 · SteamCMD · Oxide stable

Après un wipe, Rust peut afficher `Server startup complete` alors que les plugins sont inactifs. Sur un serveur x2, la première caisse peut alors donner le butin d’un serveur classique.

**Rust-France vérifie les mises à jour de Rust et d’Oxide à chaque démarrage.** L’image contrôle ensuite qu’Oxide est actif, repère les erreurs du compilateur et compte les plugins dont elle observe le chargement. Un rapport dans Ptérodactyl indique ce qui a fonctionné, ce qui a été réparé et ce qui demande votre attention.

> [!IMPORTANT]
> **Version candidate.** Les essais ont été réalisés en laboratoire. Testez d’abord sur une copie isolée et sauvegardez le volume avant toute utilisation en production.

## Les quatre contrôles au démarrage

| Étape | Ce que fait l’image |
| --- | --- |
| **1 · Mise à jour de Rust** | SteamCMD vérifie les fichiers avec `validate`. L’image recoupe le résultat avec le journal Steam, le manifeste et les binaires. En cas d’erreur récupérable comme `0x486`, elle réessaie une fois. Le diagnostic conserve l’erreur intermédiaire sans l’envoyer à la console. |
| **2 · Installation d’Oxide** | L’image vérifie le ZIP Linux officiel, l’extrait à part, contrôle sa compatibilité avec Rust puis relit les fichiers installés. En cas d’erreur temporaire, elle peut faire jusqu’à trois tentatives. Si la vérification échoue, le jeu ne démarre pas. |
| **3 · Chargement d’Oxide** | Dès le lancement de Rust, l’image cherche les signes de chargement d’Oxide et vérifie sa version. En cas de doute, elle interroge le jeu via WebRCON. Si Rust démarre sans Oxide, une réparation est possible sous conditions. |
| **4 · Compilation et plugins** | `Oxide.Compiler` transforme les fichiers `.cs` en plugins exécutables. L’image signale les erreurs du compilateur et les écarts entre plugins observés et fichiers présents. Ce seul avertissement ne relance pas le serveur. |

Rust gère la carte et les sauvegardes. L’image laisse la génération de carte se terminer, même au-delà de cinq minutes. Une fois le serveur prêt, la console reste disponible et l’image ne recherche plus de mises à jour pendant la partie.

<details>
<summary>Comment l’image vérifie-t-elle la mise à jour d’Oxide ?</summary>

L’image consulte la [dernière publication stable d’Oxide.Rust](https://github.com/OxideMod/Oxide.Rust/releases/latest). Elle contrôle la provenance du ZIP, sa taille et son empreinte SHA-256 publiée par GitHub. Elle refuse notamment un retour à une version antérieure à celle enregistrée ou une archive modifiée sous le même numéro.

Avant l’installation, elle vérifie les chemins et le contenu du ZIP, puis compare les identifiants des sept DLL que cette version d’Oxide modifie. Le message `Done updating uMod!` arrive après les contrôles sur disque. L’image vérifie ensuite dans la console du lancement en cours que le noyau Oxide, l’extension C# et la version attendue d’Oxide.Rust se chargent.

**Essai simulé avec un ZIP corrompu.** L’image a rejeté la première archive avant extraction parce que son empreinte était incorrecte. La deuxième tentative a réussi avec l’archive conforme.

</details>

<details>
<summary>Quand le serveur peut-il être relancé automatiquement ?</summary>

Si Rust indique un démarrage sans mod et que deux contrôles WebRCON concordent sur l’absence d’Oxide, l’image demande un arrêt propre. Après confirmation de l’arrêt et contrôle de la carte et de la sauvegarde, elle peut réinstaller Oxide depuis le ZIP déjà vérifié et relancer Rust **une seule fois**.

Une simple perte de connexion ne suffit pas à autoriser cette réparation. Une carte personnalisée par URL ou des sauvegardes ambiguës l’excluent. L’image n’ajoute aucun blocage réseau pendant ces contrôles.

</details>

## Lire le résultat sans SSH

Dans Ptérodactyl, ouvrez **Fichiers → logs → startup**. Consultez `dernier-demarrage.txt` pour le dernier lancement et `dernier-incident.txt` pour la dernière anomalie enregistrée.

Extrait abrégé d’une mise à jour réelle en laboratoire, le 21 décembre 2026. **SteamCMD a eu besoin de deux essais. Rust a démarré une seule fois.**

```text
Résultat  |  SUCCÈS APRÈS RÉPARATION

Steam 1/2  |  ÉCHEC steam-state-0x486 sur Facepunch.Console.dll
Steam 2/2  |  OK, build 27502668
Oxide 2.0.8159 installé  |  34 fichiers vérifiés
Oxide 2.0.8159 détecté avant RCON en 15,231 s
Oxide.Compiler démarré
Plugins observés / fichiers .cs  |  2/2
```

Rust est passé de `27466794` à `27502668` et Oxide de `2.0.8115` à `2.0.8159`. Dans cet essai, l’image a détecté Oxide 15 secondes après le lancement de Rust et confirmé le démarrage du serveur environ une minute après ce lancement.

## Oxide est actif, mais les plugins fonctionnent-ils ?

| Essai en laboratoire | Plugins / fichiers `.cs` | Interprétation |
| --- | --- | --- |
| Mise à jour en ligne | **2/2** | Oxide chargé. Les deux plugins ont aussi été confirmés par WebRCON pendant l’essai. |
| Essai hors réseau avec compilateur déjà installé | **2/2** | Le téléchargement du compilateur a échoué. La copie locale a démarré et les deux plugins ont été confirmés par WebRCON. |
| Panne provoquée du compilateur, téléchargements simulés | **0/2** | Oxide chargé, compilation impossible. Le rapport signale le défaut du compilateur. |
| Serveur sans plugin, en ligne | **0/0** | Démarrage normal. Aucun plugin obligatoire. |

Le compteur compare les chargements observés aux fichiers `.cs` à la racine de `oxide/plugins/`. Vérifiez en jeu les fonctions indispensables. L’image ne met pas à jour vos plugins et ne répare pas automatiquement le compilateur.

<details>
<summary>Diagnostic, commandes de console et historique sur 30 jours</summary>

- **Serveur démarré avec avertissement** — après `Rust-France: runtime confirme.`, saisissez séparément `oxide.version` et `oxide.plugins` dans la console. Vérifiez les plugins indispensables et les erreurs de compilation dans `oxide/logs/`.
- **Démarrage bloqué** — relevez la dernière étape, le code d’erreur et les versions. Évitez les arrêts forcés en série et conservez le dossier `.rust-france/` qui sert à la reprise.
- **Incident précédent** — comparez les dates UTC de `dernier-demarrage.txt` et `dernier-incident.txt`. Un démarrage réussi peut laisser en place le rapport d’un incident plus ancien.
- **Historique** — chaque dossier horodaté de `history/` contient un rapport et un diagnostic JSON. La rotation au démarrage vise 30 jours dans une limite de 50 Mio. Gardez les journaux bruts et les secrets hors des discussions publiques.

</details>

## Configuration dans Ptérodactyl

Pour un essai isolé, l’administrateur renseigne cette référence dans **Docker Image**. Conservez votre commande **Startup** si elle est compatible.

```text
ghcr.io/rust-france/games:rust
```

<details>
<summary>Vérifier la compatibilité avant de changer d’image</summary>

| Élément | Configuration attendue |
| --- | --- |
| Installation | Serveur existant avec SteamCMD et Rust dans le volume persistant `/home/container`, accessible en écriture à l’utilisateur du conteneur, sans droits root |
| Rust | Application `258550`, branche publique, `AUTO_UPDATE` vide ou `1` |
| Oxide | `FRAMEWORK=oxide` recommandé. Carbon et les branches expérimentales sont exclus. |
| Démarrage | Commande `RustDedicated` compatible, identité explicite et ports attribués par le Panel. Les scripts shell personnalisés ne sont pas pris en charge. |
| Carte | Carte procédurale avec taille et seed, ou URL HTTPS seule pour une carte personnalisée |
| Console | WebRCON activé, adresse IPv4 locale au conteneur et mot de passe fourni par une variable du Panel |

Testez d’abord sur une copie isolée, notamment si vos plugins dépendent de bibliothèques natives. Cette version ne fournit ni npm ni libxml2.

Avant toute bascule, arrêtez proprement le serveur, sauvegardez le volume et notez l’image précédente. Conservez l’identité, les ports et les paramètres de carte. Le changement d’image ne lance aucun wipe. Revenir à l’image précédente ne restaure pas les fichiers modifiés.

</details>

## Origine et licences

Les contributions originales de Rust-France sont sous [licence MIT](LICENSE.md), y compris celles de l’image distribuée. Les [mentions des tiers](THIRD_PARTY.md) précisent la portée de la licence et les conditions propres aux autres composants.

Les [sources Debian de cette image](https://github.com/rust-france/games/releases/tag/debian-sources-0ac3eac4c4f4) sont disponibles séparément. La page indique l’empreinte de l’image, les fichiers à télécharger et la procédure de vérification.

L’image est basée sur l’environnement [ParkerVCP / Pelican Eggs](https://github.com/pelican-eggs/yolks/tree/10efc5dc634041daae3665f5f51b312bf0d2fd0c/games/rust) et son wrapper de console. La [licence MIT du projet amont](https://github.com/pelican-eggs/yolks/blob/10efc5dc634041daae3665f5f51b312bf0d2fd0c/LICENSE.md) couvre ses contributions. Les autres composants conservent leurs licences respectives.

[Construire et tester en local](BUILD.md) · [Sources Debian](https://github.com/rust-france/games/releases/tag/debian-sources-0ac3eac4c4f4)
