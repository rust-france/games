# Components and licenses

This repository contains the build recipe and startup scripts. Rust-France distributes its original contributions under the [MIT License](LICENSE.md). Third-party components retain their own licenses.

## Scope of the MIT License

Rust-France also grants the MIT License to recipients of its original contributions included in the following Linux amd64 image, including the scripts from the [reference revision](https://github.com/rust-france/games/tree/16b770038155b9cd9c2a07c3b37ece10ebab3aee).

```text
ghcr.io/rust-france/games@sha256:0ac3eac4c4f4ebd3d8c36c1e81ee3b2498436115826453484d1de821f08d4409
```

For those contributions, the MIT License supersedes the internal-use restriction in the historical notice embedded in that image. Retain the MIT License text and copyright notice with all copies or substantial portions of this code. Each third-party component remains subject to its own license.

The [corresponding Debian sources](https://github.com/rust-france/games/releases/tag/1.0.0) include package versions from intermediate layers. The archive’s `SOURCES.tsv` maps each binary package to its source version. The [npm notices](NOTICE.npm.txt) supplement the licenses preserved in inherited layers.

## Upstream scripts

| Component | Origin and use | License |
| --- | --- | --- |
| ParkerVCP / Pelican Eggs | [Rust recipe and scripts](https://github.com/pelican-eggs/yolks/tree/10efc5dc634041daae3665f5f51b312bf0d2fd0c/games/rust). Our `entrypoint.sh` incorporates parts of the original script. The parent image provides the console wrapper. | [MIT, Matthew Penner, 2020](LICENSE.upstream.md) |
| Docker Node | [Node image entrypoint](https://github.com/nodejs/docker-node/blob/b88a487c8c7dc48b1990f1321fec1b15074b6387/22/bookworm-slim/docker-entrypoint.sh), supplied by the parent image. | [MIT, Joyent, Inc. and other Node.js contributors, 2015](LICENSE.docker-node.txt) |

Both notices are reproduced unchanged from [Pelican Eggs](https://github.com/pelican-eggs/yolks/blob/10efc5dc634041daae3665f5f51b312bf0d2fd0c/LICENSE.md) and [docker-node](https://github.com/nodejs/docker-node/blob/b88a487c8c7dc48b1990f1321fec1b15074b6387/LICENSE).

## Components in a rebuild

- The [Dockerfile](Dockerfile) pins the parent image by digest. It copies the notices above and the project license to `/usr/share/doc/rust-france/`.
- The parent image includes [Node.js](https://github.com/nodejs/node/blob/v22.23.5/LICENSE), [Yarn](https://github.com/yarnpkg/yarn/blob/v1.22.22/LICENSE) and [ws](https://github.com/websockets/ws/blob/8.23.0/LICENSE). Their licenses and those of their dependencies continue to apply. The Docker Node entrypoint and the Node.js runtime have separate licenses.
- Debian packages retain their respective licenses. See `/usr/share/doc/<package>/copyright` and, for the retained MIME cache, `/opt/rust-france/shared-mime-info.copyright`. The [package list](debian12.lock) and [archive checksums](debian12.sha256) cover packages added or upgraded during the build. Inherited layers also contain components.
- This repository excludes the SteamCMD, Rust Dedicated Server, Oxide and Oxide compiler binaries and the operator’s plugins. Software used from the persistent volume or downloaded at startup remains subject to its own terms.

## Before redistributing an image

The [build instructions](BUILD.md) are intended for local verification. Before redistribution, review every layer of the selected image, retain license notices and provide access to corresponding source code where the licenses require it. See [Debian’s redistribution guidance](https://www.debian.org/CD/vendors/legal). Package lists and digests alone do not provide the source code. For a different build, verify that the sources match the versions you actually distribute.
