# 使用可复现的 Python 3.11 精简运行环境。
FROM python:3.11-slim
# 禁止生成字节码并让日志立即输出到容器 stdout。
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/tmp/logistics-agent-data
WORKDIR /app
# 先复制锁定依赖以复用 Docker 构建缓存。
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# 复制 FastAPI 应用、本地知识和同源前端。
COPY app ./app
COPY knowledge ./knowledge
COPY public ./public
COPY reports ./reports
EXPOSE 8000
# 使用 Uvicorn 启动生产 ASGI 应用；默认 8000，平台注入 $PORT 时（Render/HF Spaces）自动改用该端口。
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
