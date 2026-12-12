FROM node:22-alpine

WORKDIR /app

# 先拷依赖清单再装，利用 Docker 层缓存
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src ./src
COPY assets ./assets
COPY tools ./tools

ENV NODE_ENV=production
# 状态目录放挂载点（docker run -v xcai-state:/data）
ENV XCAI_STATE_DIR=/data

CMD ["node", "src/cli.js"]
