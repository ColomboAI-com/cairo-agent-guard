FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS toolchain
WORKDIR /app
COPY package.json package-lock.json ./

FROM toolchain AS build
RUN npm ci
COPY . .
RUN npm run build

FROM toolchain AS production-dependencies
RUN npm ci --omit=dev --ignore-scripts

FROM ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS runtime-packages
ARG TARGETARCH
ADD --checksum=sha256:35c73c792a6ce047deb1091ae0aeaeb633ae6e4997da761cf72c00fe738fe4a6 https://codeload.github.com/canonical/chisel-releases/tar.gz/c97c41f8b3ad1eaf380dca9c5ecb01b3fc32bb65 /tmp/jammy-slices.tar.gz
# Keep signed Ubuntu package provenance in the emitted Chisel manifest.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl zstd jq && \
    rm -rf /var/lib/apt/lists/* && \
    case "$TARGETARCH" in \
      amd64) checksum=caa1f84ef144c3311d95ee464c1b72dd237e99055a8c58b791a5591abd42d9a1 ;; \
      arm64) checksum=081cd2fb438f735cc79a0e6310ffe43f3a06abb312027a7e4b59afa7a2399769 ;; \
      *) echo "Unsupported runtime architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/canonical/chisel/releases/download/v1.5.1/chisel_v1.5.1_linux_${TARGETARCH}.tar.gz" -o /tmp/chisel.tar.gz && \
    echo "$checksum  /tmp/chisel.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/chisel.tar.gz -C /usr/local/bin chisel && \
    mkdir -p /slices /runtime && \
    tar -xzf /tmp/jammy-slices.tar.gz -C /slices --strip-components=1 && \
    chisel cut --release /slices --root /runtime base-files_base base-files_release-info \
      base-files_chisel libc6_libs libstdc++6_libs ca-certificates_data && \
    chmod 1777 /runtime/tmp && \
    zstdcat /runtime/var/lib/chisel/manifest.wall | jq -c 'select(.kind == "package")'

# Enforce the Jammy security fix floors for the four reviewed advisories.
RUN set -eu; \
    zstdcat /runtime/var/lib/chisel/manifest.wall > /tmp/runtime-manifest.jsonl; \
    verify_package() { \
      version=$(jq -ser --arg name "$1" \
        'map(select(.kind == "package" and .name == $name)) | if length == 1 then .[0].version else error("Missing or duplicate package: " + $name) end' \
        /tmp/runtime-manifest.jsonl); \
      echo "$1 $version"; \
      dpkg --compare-versions "$version" ge "$2"; \
    }; \
    verify_package libc6 2.35-0ubuntu3.20; \
    verify_package libgcc-s1 '12.3.0-1ubuntu1~22.04.5'; \
    verify_package libstdc++6 '12.3.0-1ubuntu1~22.04.5'

FROM scratch
ENV NODE_ENV=production PORT=3000 SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
WORKDIR /app
COPY --from=runtime-packages /runtime/ /
COPY --from=toolchain /usr/local/bin/node /nodejs/bin/node
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/scripts/check-launch-page.mjs ./scripts/check-launch-page.mjs
COPY --from=production-dependencies /app/node_modules ./node_modules
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/nodejs/bin/node", "node_modules/vinext/dist/cli.js"]
CMD ["start", "--hostname", "0.0.0.0"]
