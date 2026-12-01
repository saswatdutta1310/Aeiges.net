FROM node:22-alpine AS builder

WORKDIR /app
RUN corepack enable

ARG VITE_AEGIS_HUB_URL=http://127.0.0.1:8080
ARG VITE_AEGIS_WS_URL=
ENV VITE_AEGIS_HUB_URL=${VITE_AEGIS_HUB_URL}
ENV VITE_AEGIS_WS_URL=${VITE_AEGIS_WS_URL}

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/web/package.json apps/web/
COPY apps/tui/package.json apps/tui/

RUN pnpm install --frozen-lockfile

COPY packages/core ./packages/core
COPY apps/web ./apps/web
COPY apps/tui ./apps/tui

RUN pnpm --filter @aegis/core build && pnpm --filter @aegis/web build

FROM nginx:1.27-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

EXPOSE 80
ENTRYPOINT ["/docker-entrypoint.sh"]
