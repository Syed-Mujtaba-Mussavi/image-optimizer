# syntax=docker/dockerfile:1

FROM node:20-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM node:20-slim AS prod-deps
WORKDIR /app
ENV NODE_ENV=production

COPY service/package.json service/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && \
    node -e "require('sharp'); require('ssim.js');" && \
    npm cache clean --force

FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=127.0.0.1 \
    PORT=8080

COPY --from=builder /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY service/server.cjs service/worker.cjs ./service/

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const raw=(process.env.HOST||'127.0.0.1').trim().replace(/^\\[|\\]$/g,'');const host=(!raw||raw==='0.0.0.0')?'127.0.0.1':(raw==='::'||raw==='::0'||raw==='0:0:0:0:0:0:0:0')?'::1':raw;const target=host.includes(':')?'['+host+']':host;fetch('http://'+target+':'+(process.env.PORT||'8080')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "service/server.cjs"]
