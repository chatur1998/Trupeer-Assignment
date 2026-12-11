# Playwright's image ships Chromium + every system library it needs for PDF export.
FROM mcr.microsoft.com/playwright:v1.66.0-noble
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/server/scripts packages/server/scripts
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4310 DATA_DIR=/data
VOLUME /data
EXPOSE 4310
CMD ["npm", "run", "start", "-w", "@studio/server"]
