# syntax=docker/dockerfile:1

FROM rust:1-slim-bookworm AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends musl-tools pkg-config \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add x86_64-unknown-linux-musl

WORKDIR /app

COPY Cargo.toml Cargo.lock ./
COPY services/seeders/Cargo.toml services/seeders/
RUN mkdir services/seeders/src \
    && echo "fn main() {}" > services/seeders/src/main.rs \
    && cargo build --release --target x86_64-unknown-linux-musl \
    && rm -rf services/seeders/src

COPY services/seeders/src ./services/seeders/src
RUN touch services/seeders/src/main.rs \
    && cargo build --release --target x86_64-unknown-linux-musl \
    && cp target/x86_64-unknown-linux-musl/release/magnet-seeders /magnet-seeders

FROM scratch

COPY --from=builder /magnet-seeders /magnet-seeders

ENV BIND_ADDR=0.0.0.0:8080

EXPOSE 8080/tcp
EXPOSE 6881/udp

ENTRYPOINT ["/magnet-seeders"]
