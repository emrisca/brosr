# Self-host the Brosr relay

Starting a room in the desktop app or CLI tries the Compaq relay at
`https://hp-compaq-8000.tailde46b4.ts.net:8452`. Brosr gives the WebSocket
handshake up to 650 ms while preparing the browser. A failed or timed-out
handshake starts the bundled local relay. The room and invite keep the chosen
relay until you start a new room.

## Choose a relay

Pass an HTTPS origin on your LAN or tailnet. Caddy serves the landing page
on that origin and upgrades `/room` to a secure WebSocket.

```sh
node host/cli.mjs start --browser=zen --relay-url=https://relay.example.ts.net:8452
node host/cli.mjs start --browser=zen --relay-url=local
```

Set `BROSR_RELAY_URL` in the desktop app's launch environment to choose a
different relay for the app. The CLI flag takes precedence. An explicit CLI
`--port` selects local mode unless you also pass `--relay-url`.

Each invite uses the selected relay's address. For a Compaq room, both
participants need access to Compaq over Tailscale. On local fallback, guests
need access to the host address shown in the invite. For a Kino watch party,
share the Kino tab through Brosr. Each participant opens Kino from their own
browser and needs their own access to it.

The dedicated service stays up independently of the host browser. The shared
tab still depends on the browser that owns it. Canvas and Notes can sync live
in a dedicated room. Use local mode to open or save to the host's private
document library.

## Run with Docker and Caddy

From the repository root on the relay server, run:

```sh
docker compose -f docker-compose.relay.yml up -d --build
curl -fsS http://127.0.0.1:8787/health
```

The container publishes on loopback by default. It serves the landing page,
Canvas, Notes, Chess, and the room WebSocket. The shared image disables the
private document API. Set `BROSR_BIND_IP` and `BROSR_BIND_PORT` if Caddy needs
to reach the container through a different host address. Use a private address
and restrict access to the intended clients.

On a server with Tailscale HTTPS enabled, add a Caddy site using the server's
actual tailnet DNS name. This example assumes Caddy runs on the same host and
can obtain its Tailscale certificate.

```caddyfile
relay.example.ts.net:8452 {
    reverse_proxy 127.0.0.1:8787
}
```

Verify the HTTPS route from a tailnet client, then host a room with the URL:

```sh
curl -fsS https://relay.example.ts.net:8452/health
node host/cli.mjs start --browser=zen --relay-url=https://relay.example.ts.net:8452
```

For deployment diagnostics, run `docker compose -f docker-compose.relay.yml logs -f relay`.

## Room directory service

The landing page's saved rooms, previews and appearance come from a second,
small server, `space/server.mjs`. It keeps them in `/data/space.json`.

```sh
docker run -d --name brosr-space --restart unless-stopped \
  -p 127.0.0.1:8788:8788 \
  -v "$PWD/space/server.mjs:/app/server.mjs:ro" -v brosr-space-data:/data \
  node:20-alpine node /app/server.mjs
```

Route `/space/*` to it beside the relay. It has no login, so keep it on a
private network.

```caddyfile
relay.example.ts.net:8452 {
    handle /space/* {
        reverse_proxy 127.0.0.1:8788
    }
    handle {
        reverse_proxy 127.0.0.1:8787
    }
}
```
