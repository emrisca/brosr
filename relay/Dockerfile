FROM rust:1-bookworm AS build
WORKDIR /build
COPY relay/Cargo.toml relay/Cargo.lock ./
COPY relay/src ./src
RUN cargo build --locked --release

FROM debian:bookworm-slim
WORKDIR /srv/brosr
COPY --from=build /build/target/release/brosr-relay /usr/local/bin/brosr-relay
COPY landing ./landing
COPY assets ./assets
COPY spike/fixtures ./fixtures
ENV HOST=0.0.0.0 PORT=8787 LANDING=/srv/brosr/landing ASSETS=/srv/brosr/assets \
    FIXTURES=/srv/brosr/fixtures BROSR_DOCS_DISABLED=1
USER 65534:65534
EXPOSE 8787
ENTRYPOINT ["brosr-relay"]
