FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends racket ca-certificates git curl libssl3t64 && rm -rf /var/lib/apt/lists/*
ENV PLTUSERHOME=/opt/racket-home
RUN mkdir -p /opt/racket-home /app && groupadd --gid 10001 publy && useradd --uid 10001 --gid 10001 --home-dir /opt/racket-home publy && chown -R 10001:10001 /opt/racket-home /app
USER 10001:10001
WORKDIR /app
RUN git clone https://github.com/turlamai/permit.git /tmp/permit && git -C /tmp/permit checkout --detach bba48fd460de6602d1d62afe7644c0ebd2dd62e6 && raco pkg install --auto --batch --no-docs --name permit /tmp/permit
RUN raco pkg install --auto --batch --no-docs --name crypto-lib 'https://github.com/rmculpepper/crypto.git?path=crypto-lib#713eaaf45a5e6c55bd3e97a32b2a90f61ef13c4f' && raco pkg install --auto --batch --no-docs unix-socket-lib
COPY --chown=10001:10001 racket/ /app/racket/
RUN raco make racket/server/fixture-runtime.rkt racket/server/commerce-probe.rkt
# Host networking in compose keeps the existing loopback-only listener.
EXPOSE 8081
CMD ["racket","racket/server/fixture-runtime.rkt","8081"]
