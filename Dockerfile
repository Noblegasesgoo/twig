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
USER node
RUN node -e "new (require('better-sqlite3'))(':memory:').close()" \
    && node dist/cli.js team --help
EXPOSE 8578
CMD ["node", "dist/cli.js", "team", "serve"]
