FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY versions ./versions
COPY scenarios ./scenarios
COPY fixtures ./fixtures

RUN mkdir /data && chown node:node /data
USER node

EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/state > /dev/null || exit 1
CMD ["node", "server.js"]
