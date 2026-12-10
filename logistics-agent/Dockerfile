# 使用与目标运行环境一致的 Node.js 20 精简镜像。
FROM node:20-alpine
# 将容器工作目录固定为应用目录。
WORKDIR /app
# 先复制依赖清单以复用 Docker 构建缓存。
COPY package.json package-lock.json ./
# 仅安装锁文件指定的生产依赖并清理 npm 缓存。
RUN npm ci --omit=dev && npm cache clean --force
# 复制应用源码、静态页面与测试之外所需的运行文件。
COPY src ./src
# 复制带来源证据编号的本地检索知识库。
COPY knowledge ./knowledge
# 复制浏览器端静态资源。
COPY public ./public
# 声明容器对外提供服务的端口。
EXPOSE 8000
# 将 SQLite 文件定向到容器可写的临时目录。
ENV DATA_DIR=/tmp/logistics-agent-data
# 以前台方式启动单个 Node.js Web 进程。
CMD ["node", "src/server.js"]
