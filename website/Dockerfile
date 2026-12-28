FROM node:22-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6 AS toolchain
WORKDIR /app
COPY package.json package-lock.json ./

FROM toolchain AS build
RUN npm ci
COPY . .
RUN npm run build

FROM toolchain AS production-dependencies
RUN npm ci --omit=dev --ignore-scripts

FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533 AS node-runtime

FROM toolchain AS runtime-libraries
# Keep package metadata and licenses alongside the native runtime libraries.
RUN --network=none --mount=from=node-runtime,target=/retained \
    cd /retained && mkdir /selected && \
    cp -a --parents usr/lib/*/libgcc_s.so.1 usr/lib/*/libgomp.so.1* usr/lib/*/libstdc++.so.6* \
      usr/share/doc/gcc-14-base usr/share/doc/libgcc-s1 usr/share/doc/libgomp1 usr/share/doc/libstdc++6 \
      var/lib/dpkg/status.d/gcc-14-base* var/lib/dpkg/status.d/libgcc-s1* \
      var/lib/dpkg/status.d/libgomp1* var/lib/dpkg/status.d/libstdc++6* /selected

# Use the base CA bundle and Node's bundled OpenSSL.
FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=runtime-libraries /selected/ /
COPY --from=node-runtime /nodejs/ /nodejs/
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=production-dependencies /app/node_modules ./node_modules
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/nodejs/bin/node", "node_modules/vinext/dist/cli.js"]
CMD ["start", "--hostname", "0.0.0.0"]
