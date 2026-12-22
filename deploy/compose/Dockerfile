# Experimental self-hosted image: the repository's Workers on workerd. Build from the repository root.
FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f AS build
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

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/workerd /usr/local/bin/workerd
COPY --from=build --chown=node:node /out/bundle /app/bundle
COPY deploy/compose/config.mjs deploy/compose/render.mjs deploy/compose/entrypoint.sh /app/compose/
COPY LICENSE /app/LICENSE
RUN mkdir /data && chown node:node /data
USER node
ENTRYPOINT ["/bin/sh", "/app/compose/entrypoint.sh"]
CMD ["serve"]
