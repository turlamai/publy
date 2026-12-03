FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
ARG RACKET_VERSION=9.3
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git curl libssl3t64 libgmp10 libsqlite3-0 libncurses6 && rm -rf /var/lib/apt/lists/*
# Match the verified CI runtime, rather than Ubuntu's older Racket package.
RUN curl --fail --location --retry 3 "https://download.racket-lang.org/installers/${RACKET_VERSION}/racket-${RACKET_VERSION}-x86_64-linux-cs.sh" -o /tmp/racket.sh && sh /tmp/racket.sh --in-place --dest /opt/racket && rm /tmp/racket.sh
ENV PATH=/opt/racket/bin:$PATH
ENV PLTUSERHOME=/opt/racket-home
RUN racket --version && mkdir -p /opt/racket-home /opt/deps /app && groupadd --gid 10001 publy && useradd --uid 10001 --gid 10001 --home-dir /opt/racket-home publy && chown -R 10001:10001 /opt/racket-home /opt/deps /app
USER 10001:10001
WORKDIR /app
RUN raco pkg install --auto --batch --no-docs --name crypto-lib 'https://github.com/rmculpepper/crypto.git?path=crypto-lib#713eaaf45a5e6c55bd3e97a32b2a90f61ef13c4f'
RUN git clone https://github.com/turlamai/permit.git /opt/deps/permit && git -C /opt/deps/permit checkout --detach bba48fd460de6602d1d62afe7644c0ebd2dd62e6 && raco pkg install --auto --batch --no-docs --name permit /opt/deps/permit
RUN raco pkg install --skip-installed --auto --batch --no-docs unix-socket-lib
COPY --chown=10001:10001 racket/ /app/racket/
RUN raco make racket/server/fixture-runtime.rkt racket/server/commerce-probe.rkt && racket -e '(dynamic-require (quote racket/unix-socket) (quote unix-socket-connect))'
EXPOSE 8081
CMD ["racket","racket/server/fixture-runtime.rkt","8081"]
