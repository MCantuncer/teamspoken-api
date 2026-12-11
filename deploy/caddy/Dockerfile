# syntax=docker/dockerfile:1

# Caddy with the layer4 module, so one TCP port 443 serves both HTTPS and TURN
# over TLS: connections that ask for TURN_DOMAIN are unwrapped and handed to
# LiveKit's TURN listener, everything else is the website as usual.
# Versions are pinned: caddy-l4 v0.1.3 requires Caddy 2.11.7 or newer.

FROM caddy:2.11-builder AS build
RUN xcaddy build v2.11.7 --with github.com/mholt/caddy-l4@v0.1.3

FROM caddy:2.11-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
