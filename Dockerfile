FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/NickB-VTIZ/TDmap"
LABEL org.opencontainers.image.description="TDmap: camera's, netwerk en gebouwbeheer op het grondplan"
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=3080 TZ=Europe/Brussels
# ping voor de monitoring (SmokePing-stijl); werkt zonder root via ICMP-datagramsockets
RUN apt-get update && apt-get install -y --no-install-recommends iputils-ping && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
