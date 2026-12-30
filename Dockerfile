# ---------- Stage 1: build ----------
FROM node:24-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json ./
# The postinstall step runs prisma generate, so it needs the schema and config first.
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY . .
RUN npx prisma generate && npm run build

# ---------- Stage 2: run ----------
FROM node:24-alpine AS run
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# --ignore-scripts: the prisma CLI isn't installed here; the generated client is copied from the build stage.
RUN npm ci --omit=dev --omit=peer --ignore-scripts && npm cache clean --force && rm -rf /root/.cache
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/dist ./dist
# Uploaded documents (UPLOAD_DIR) are written here, so the node user must own it.
RUN mkdir -p /app/uploads && chown node:node /app/uploads
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
