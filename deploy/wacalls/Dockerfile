FROM --platform=$BUILDPLATFORM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS source
WORKDIR /work
COPY source.tar.gz source.sha256 ./
RUN sha256sum -c source.sha256 && mkdir /src && tar -xzf source.tar.gz -C /src

FROM source AS web
WORKDIR /src/client
COPY package-lock.json ./
RUN npm ci --no-audit --no-fund && npm run build

FROM --platform=$BUILDPLATFORM golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /src
COPY collect-go-licenses.sh /usr/local/bin/collect-go-licenses.sh
COPY go-license-fallbacks /usr/local/share/wacalls/go-license-fallbacks
COPY go.mod go.sum ./
RUN go mod download && go mod verify \
    && go mod download all \
    && sh /usr/local/bin/collect-go-licenses.sh /out/go-licenses /usr/local/share/wacalls/go-license-fallbacks
COPY --from=source /src/cmd ./cmd
COPY --from=source /src/internal ./internal
COPY --from=web /src/client/dist ./internal/app/webui/dist
ARG TARGETOS TARGETARCH
RUN GOOS="$TARGETOS" GOARCH="$TARGETARCH" go build -mod=readonly -buildvcs=false -trimpath -ldflags "-s -w -X main.version=a6f66b9" -o /out/wacalls ./cmd/server

FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab
LABEL org.opencontainers.image.title="WaCalls" \
      org.opencontainers.image.source="https://github.com/s-actom/arcanex-voice" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.revision="a6f66b912b6eb3e6970dae8b6460d54370426714"
RUN addgroup -S app && adduser -S -G app -h /app app && mkdir -p /data && chown app:app /data
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/wacalls /usr/local/bin/wacalls
COPY --from=source /src/LICENSE /usr/share/licenses/wacalls/LICENSE
COPY --from=source /src/internal/voip/codec/mlow/LICENSE /usr/share/licenses/wacalls/mlow/LICENSE
COPY --from=build /out/go-licenses /usr/share/licenses/wacalls/go
COPY THIRD_PARTY_NOTICES.md MPL-2.0.txt /usr/share/licenses/wacalls/
WORKDIR /app
USER app
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1
ENTRYPOINT ["wacalls"]
CMD ["-addr=:8080", "-db=/data/wacalls.db"]
