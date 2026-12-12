FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/kenwise-server

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY bin ./bin
COPY apps/engine ./apps/engine
COPY apps/desktop/renderer ./apps/desktop/renderer
COPY apps/worker ./apps/worker
COPY packages/protocol ./packages/protocol
RUN rm -rf ./apps/engine/tests && chmod +x ./bin/kenwise ./apps/engine/server.mjs ./apps/engine/node-client.mjs

ENV EV_HOST=127.0.0.1
ENV EV_PORT=4317
ENV EV_PLACE=cloud
ENV EV_DATA_DIR=/var/lib/kenwise
ENV KENWISE_USE_XDG=1

VOLUME ["/var/lib/kenwise"]
EXPOSE 4317

CMD ["node", "apps/engine/server.mjs"]
