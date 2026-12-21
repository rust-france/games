FROM ghcr.io/parkervcp/games@sha256:44564fa86230cc8e3cc2a91b221ca2f4af15357a8d35e8e954a94e893578d2c4
USER root
RUN --mount=type=bind,source=debs,target=/checked-debs,ro \
    --mount=type=bind,source=debian12.sha256,target=/packages.sha256,ro \
    set -eu; cd /checked-debs; \
    count=$(wc -l < /packages.sha256); \
    test "$count" = 36; \
    echo 'f19a4eaa88d3b994779f96dde68071297227f2d8271e03134354b2a357b70aa9  /packages.sha256' | sha256sum --strict -c -; \
    test "$(find . -mindepth 1 -printf x | wc -c)" = "$count"; \
    test "$(find . -maxdepth 1 -type f -name '*.deb' -printf x | wc -c)" = "$count"; \
    sha256sum --strict --quiet -c /packages.sha256; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get --no-install-recommends --no-remove -y install /checked-debs/*.deb; \
    audit=$(dpkg --audit); test -z "$audit"; \
    apt-get check
USER container
# The parent supplies USER, ENTRYPOINT and CMD. Fail if its existing tools do not qualify.
RUN test "$(uname -m)" = x86_64 && test "$(id -u)" != 0 && test -x /wrapper/wrapper.js && command -v flock && command -v timeout && command -v curl && command -v unzip && node -e "const [m,n]=process.versions.node.split('.').map(Number); if(m<14 || (m===14 && n<17))process.exit(1)"
RUN printf '%s\n' \
    'ea989fb614347e2e54d320f61757961ff603b60022673f9255daea6d23227c1c  /entrypoint.sh' \
    'a15ac9589c04baf9da95b08e0e79b5cf1d75ab8dc64e06a5e68e4ceb0ad7c8ea  /usr/local/bin/docker-entrypoint.sh' \
    '59d38d76b68c89e22a8b9aebd555d96ffa21dbdfe184edf4987348444f13dfd9  /wrapper/wrapper.js' | sha256sum -c -
COPY --chmod=0555 entrypoint.sh /entrypoint.sh
# BuildKit also applies chmod to a new destination directory. It must be traversable.
USER root
RUN install -d -m 0555 /opt/rust-france
USER container
COPY --chmod=0555 controller.js recovery.js steam.js oxide.js oxide-auto.js oxide-network.js oxide-archive.js oxide-layout.json early.js runtime.js supervisor.js panel.js startup-history.js startup-report.js startup-store.js /opt/rust-france/
COPY --chmod=0444 policy.json /opt/rust-france/policy.json
# A raw build never claims the specific Debian + npm recipe of a candidate.
USER root
RUN printf '%s\n' 'unqualified direct' > /opt/rust-france/recipe && chmod 0444 /opt/rust-france/recipe
USER container
RUN node -e "if (typeof require('zlib').crc32 !== 'function') process.exit(1); for (const name of ['controller','panel','supervisor','startup-history','startup-report','startup-store']) require('/opt/rust-france/'+name+'.js'); if(require('/opt/rust-france/policy.json').guard!=='pterodactyl-v1')process.exit(1)"
USER root
RUN set -eu; \
    test "$(realpath /usr/local/lib/node_modules/npm)" = /usr/local/lib/node_modules/npm; \
    test "$(readlink /usr/local/bin/npm)" = ../lib/node_modules/npm/bin/npm-cli.js; \
    test "$(readlink /usr/local/bin/npx)" = ../lib/node_modules/npm/bin/npx-cli.js; \
    test -f /usr/local/lib/node_modules/npm/package.json; \
    unlink /usr/local/bin/npm; unlink /usr/local/bin/npx; \
    find /usr/local/lib/node_modules/npm -xdev -depth -delete
USER container
RUN test "$(id -u)" != 0 && ! command -v npm && ! command -v npx && \
    test ! -e /usr/local/lib/node_modules/npm && \
    node -e "require('/wrapper/node_modules/ws'); require('/opt/rust-france/controller'); require('/opt/rust-france/supervisor')"
USER root
# Preserve the generated database and its license. It is intentionally static.
RUN set -eu; \
    test "$(cat /opt/rust-france/recipe)" = 'unqualified direct'; \
    test ! -e /usr/local/lib/node_modules/npm; \
    test "$(dpkg-query -W -f='${Version}' shared-mime-info)" = '2.2-1'; \
    test "$(dpkg-query -W -f='${Version}' libxml2:amd64)" = '2.9.14+dfsg-1.3~deb12u6'; \
    cp /usr/share/doc/shared-mime-info/copyright /opt/rust-france/shared-mime-info.copyright; \
    printf '%s\n' \
        '7952cd327a94f4ab744dfbf861fd68b71712d8ef3d9d8d2b74639bfb020a3f6b  /usr/share/mime/mime.cache' \
        '7d3a8a17181dbb253d7605f9a156a8e44c05220976565d02a432d990226fc283  /usr/share/mime/globs2' \
        '4df991aeee8be17a71087c0e95cec3123d46c76122fb1dce2cd731f7d9390b2b  /usr/share/mime/magic' \
        > /opt/rust-france/mime.sha256; \
    sha256sum --strict -c /opt/rust-france/mime.sha256; \
    dpkg --remove shared-mime-info libxml2:amd64; \
    sha256sum --strict -c /opt/rust-france/mime.sha256; \
    test ! -e /usr/bin/update-mime-database; \
    found="$(find /usr /opt -name 'libxml2.so*' -print)"; test -z "$found"; \
    audit="$(dpkg --audit)"; test -z "$audit"; \
    apt-get -s check; \
    chmod 0444 /opt/rust-france/mime.sha256 /opt/rust-france/shared-mime-info.copyright
USER container
RUN test "$(id -u)" != 0 && node --version && curl --version && sha256sum --strict -c /opt/rust-france/mime.sha256
USER root
RUN echo '1.0.2 debian36-no-npm-no-xml' > /opt/rust-france/recipe && chmod 0444 /opt/rust-france/recipe
USER container
# Include attribution in this build without changing the archived runtime.
USER root
RUN --mount=type=bind,source=LICENSE.md,target=/tmp/notice-project,ro \
    --mount=type=bind,source=LICENSE.upstream.md,target=/tmp/notice-yolks,ro \
    --mount=type=bind,source=LICENSE.docker-node.txt,target=/tmp/notice-node,ro \
    --mount=type=bind,source=THIRD_PARTY.md,target=/tmp/notice-third-party,ro \
    set -eu; dest=/usr/share/doc/rust-france; \
    install -d -m 0755 "$dest"; \
    install -m 0644 /tmp/notice-project "$dest/LICENSE.md"; \
    install -m 0644 /tmp/notice-yolks "$dest/LICENSE.upstream.md"; \
    install -m 0644 /tmp/notice-node "$dest/LICENSE.docker-node.txt"; \
    install -m 0644 /tmp/notice-third-party "$dest/THIRD_PARTY.md"
USER container
LABEL org.opencontainers.image.source="https://github.com/rust-france/games"
LABEL org.opencontainers.image.version="1.0.2"
LABEL org.opencontainers.image.description="Rust dedicated server for Pterodactyl with SteamCMD recovery, Oxide startup checks and startup reports."
COPY --chmod=0644 NOTICE.npm.txt /usr/share/doc/rust-france/NOTICE.npm.txt
