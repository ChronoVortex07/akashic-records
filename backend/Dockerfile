# knowledge-api image. Build context: backend/.
#   runtime: docker build -t knowledge-api:<sha> backend
#   tests:   docker build --target test -t knowledge-api-test backend   (source is bind-mounted at run time)
FROM python:3.13-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.lock /tmp/requirements.lock
RUN pip install --require-hashes --no-deps -r /tmp/requirements.lock

FROM base AS test
COPY requirements-dev.lock /tmp/requirements-dev.lock
RUN pip install --require-hashes --no-deps -r /tmp/requirements-dev.lock
WORKDIR /src

FROM base AS runtime
COPY src /app/src
# chmod is load-bearing: COPY keeps the build host's modes, and this server's group-only
# umask leaves source files 0660, which the unprivileged runtime user could not read.
RUN chmod -R a+rX,go-w /app \
 && useradd --system --uid 10001 --home-dir /nonexistent --shell /usr/sbin/nologin kapi \
 && mkdir -p /data && chown 10001:10001 /data
ENV PYTHONPATH=/app/src
USER 10001:10001
ENV KAPI_TOKENS_FILE=/data/tokens.json
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3).status == 200 else 1)"]
CMD ["python", "-m", "knowledge_api"]
