FROM node:24-alpine3.25 AS dependencies
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM alpine:3.25
LABEL org.opencontainers.image.source="https://github.com/endreb84/mailtandem"
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3400 DB_PATH=/var/lib/mailtandem/mailtandem.sqlite3
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libstdc++ libatomic \
    && addgroup -g 1000 node \
    && adduser -D -u 1000 -G node node \
    && install -d -o node -g node -m 0700 /var/lib/mailtandem
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json LICENSE ./
COPY src/ ./src/
COPY public/ ./public/
COPY views/ ./views/
USER node
EXPOSE 3400
CMD ["node", "src/server.js"]
