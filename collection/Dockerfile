FROM node:24-bookworm-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 KI_PYTHON=/opt/knowledge-python/bin/python KI_OCR_LANGUAGE=chi_sim+eng
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY agent/requirements.txt /tmp/knowledge-requirements.txt
RUN python3 -m venv /opt/knowledge-python && /opt/knowledge-python/bin/pip install --no-cache-dir -r /tmp/knowledge-requirements.txt && rm /tmp/knowledge-requirements.txt && mkdir -p /data && chown node:node /data
COPY --chown=node:node agent/ ./agent/
COPY --chown=node:node unit/ ./unit/
COPY --chown=node:node hub/ ./hub/
COPY --chown=node:node package.json ./package.json
USER node
ENV KI_DATABASE_PATH=/data/knowledge.sqlite KI_HOST=0.0.0.0 KI_PORT=4318
EXPOSE 4318
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4318/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "unit/cli.mjs", "start"]
