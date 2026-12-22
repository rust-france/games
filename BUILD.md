# Build and test Rust-France Docker 1.0.3

Use a clean checkout of the source release and Node.js 22 for the offline checks. To build the image, you also need Bash, GNU tools and Docker with BuildKit on a local Linux amd64 engine. Have the parent image pinned in the [Dockerfile](Dockerfile) available locally. These steps do not publish an image.

## 1. Verify the source tree

Choose a trusted revision and run the following commands from its root. The checksum manifest can detect changes to that revision. Its trustworthiness depends on how you obtained the revision.

```bash
set -euo pipefail
sha256sum --strict -c SHA256SUMS
node verify.cjs
node --test startup.test.cjs
```

The verifier checks source files and matches Debian package names, versions and architectures across both lists. It rejects unexpected files and directories at the root except for `.git`. Only `--debs` allows the `debs/` directory, so keep test output outside the checkout.

The tests use simulated inputs and require no network, npm, SteamCMD, game server or plugins. They cover Steam recovery, ambiguous Oxide releases, redirected downloads, network failures, diagnostic redaction, startup without plugins, clean shutdown, progress timing and reporting. Test a real Rust startup separately before using a rebuild on a live server.

## 2. Fetch the pinned Debian packages

Use a dedicated Debian 12 amd64 environment with i386 enabled and signed Bookworm and Bookworm security indexes. The repository lists 36 binary packages. The following commands download them to a new `debs/` directory without installing them on the host.

```bash
set -euo pipefail
mapfile -t pins < debian12.lock
test "${#pins[@]}" -eq 36
mkdir debs
(cd debs && apt-get download "${pins[@]}")
(cd debs && sha256sum --strict -c ../debian12.sha256)
```

If a mirror no longer carries an exact version, use a verified package cache or a signed Debian snapshot that contains it. Preserve APT’s file names, including any `%3a` sequences. Stop on any checksum mismatch. The list order may differ, but each file name must match its recorded digest.

## 3. Build the image locally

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

The build disables networking for `RUN` instructions. Docker may still contact a registry to resolve a missing base image. The [build context](.dockerignore) includes only the recipe, runtime files, notices and package inputs.

The Dockerfile verifies the pinned manifest and all 36 read-only package archives. It applies Debian updates, removes npm and libxml2 from the runtime, verifies the retained MIME cache and switches back to the non-root user. The controller directory has mode `0555`. The [license files and notices](THIRD_PARTY.md), including [NOTICE.npm.txt](NOTICE.npm.txt), go into `/usr/share/doc/rust-france/`.

## 4. Check the result

Test the rebuilt image against an isolated copy of the server volume. Build timestamps and package logs can differ across builds. Compare image digests to identify an exact image.

The earlier **1.0.0** image has manifest digest `sha256:0ac3eac4c4f4ebd3d8c36c1e81ee3b2498436115826453484d1de821f08d4409`. A local build of **1.0.3** has its own digest.

The OCI labels describe the image and link to the source repository. Before distributing an image, review the [third-party notices](THIRD_PARTY.md), package visibility and repository permissions in the [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
