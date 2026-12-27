FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# The locked better-sqlite3 ships Linux x64 and arm64 bindings in the package.
RUN npm ci --omit=optional --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --omit=optional --ignore-scripts

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production TWIG_TEAM_HOME=/data TWIG_TEAM_HOST=0.0.0.0
RUN install -d -m 0700 -o node -g node /data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY templates/team ./templates/team
COPY templates/archive ./templates/archive
COPY templates/spec ./templates/spec
COPY scripts/sql/ ./scripts/sql/
COPY scripts/team-keygen.mjs scripts/verify-deployment.mjs ./scripts/
# A checkout created under umask 077 can leave the root-owned UI unreadable to node.
# Only normalize public application assets. Team data stays private in /data.
RUN chmod 0755 templates templates/team templates/archive templates/spec && chmod 0644 package.json templates/team/* templates/archive/* templates/spec/*
RUN chmod 0755 scripts scripts/sql && chmod 0644 scripts/sql/* scripts/*.mjs
USER node
RUN test -r package.json && test -r templates/team/join.html && test -r templates/team/admin.html \
    && test -r templates/team/messages.html \
    && node -e "new (require('better-sqlite3'))(':memory:').close()" \
    && node dist/cli.js team --help \
    && node scripts/verify-deployment.mjs
EXPOSE 8578
CMD ["node", "dist/cli.js", "team", "serve"]
