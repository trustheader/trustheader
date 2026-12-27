# Experimental self-hosted image: the repository's Workers on workerd. Build from the repository root.
FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && node deploy/compose/build.mjs /out/bundle
# The synthetic local verifier under scripts/dev is only read by the client build's plugin; nothing
# from it is copied into the runtime stage.
# The workerd release miniflare pins, which the repository's own tests run against.
RUN cp "$(node -e 'const { createRequire } = require("node:module"); const fromMiniflare = createRequire(require.resolve("miniflare")); process.stdout.write(fromMiniflare("workerd").default)')" /out/workerd

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
# Intentionally unpinned so Debian ca-certificates security updates stay buildable.
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/workerd /usr/local/bin/workerd
COPY --from=build --chown=node:node /out/bundle /app/bundle
COPY deploy/compose/config.mjs deploy/compose/render.mjs deploy/compose/entrypoint.sh /app/compose/
COPY deploy/compose/intake /app/compose/intake
COPY LICENSE /app/LICENSE
RUN mkdir /data && chown node:node /data
USER 1000:1000
ENTRYPOINT ["/bin/sh", "/app/compose/entrypoint.sh"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8789/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["serve"]
