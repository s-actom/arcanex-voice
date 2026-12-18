<a name="instalar-o-deskvoice-na-mesma-vps-do-deskcommcrm"></a>

# Install Arcanex Voice on the ARCANEX CRM VPS

If ARCANEX CRM's Caddy already listens on ports 80 and 443, Arcanex Voice binds its dashboard
locally at `127.0.0.1:3080`. The CRM's Caddy handles public HTTPS. The proxy runs in a container,
so its loopback interface is separate from the host's.

Install Arcanex Voice, attach its Caddy to the CRM's extension network through the installer,
add a `.caddy` file, and reload the CRM's Caddy. The declared network survives updates.

Arcanex Voice's CRM connector keeps the retained ARCANEX CRM connector protocol (`deskcomm`
identifiers and setting keys). ARCANEX CRM exposes the same MCP contract (`/api/mcp` with the
`crm_*` tools) and `dsk_` REST token surface, so the connector can point at it; no live
end-to-end installation of both products is recorded yet.

<a name="como-fica-o-desenho"></a>

## Network layout

```text
Browser ── https://voz.exemplo.com.br ──▶ CRM Caddy (80/443, HTTPS)
                                          │ reads caddy-sites/*.caddy
                                          ▼
                                        <project>_caddy-sites network
                                          │ deskvoice alias
                                          ▼
                                        Arcanex Voice Caddy (HTTP :80 in the container)
                                          │
                                          └─▶ Dashboard and /voice-ws
```

Arcanex Voice publishes its dashboard on `127.0.0.1:3080` for local checks. The CRM owns public
ports 80 and 443.

<a name="antes-de-começar"></a>

## Prerequisites

1. **ARCANEX CRM with the Caddy extension point.** In the CRM checkout, run:

   ```bash
   ls caddy-sites/
   docker compose -f docker-compose.prod.yml exec caddy tail -3 /etc/caddy/Caddyfile
   ```

   Look for `README.caddy` in the directory and `import /etc/caddy/sites/*.caddy` at the end
   of the Caddy configuration. That import loads your file.

2. **A separate dashboard domain.** Point its A record at the VPS IP address. CRM Caddy issues
   the certificate with its existing `ACME_EMAIL`. Use a different domain from the CRM dashboard.
3. **Free telephony ports.** Arcanex Voice uses `5060/udp` and an audio range of
   `10000-10200/udp` by default. Check SIP first:

   ```bash
   sudo ss -lunp | grep ':5060'
   ```

   If this returns CRM's Asterisk, read [when CRM telephony is enabled](#when-crm-telephony-is-enabled).
   The installer refuses to start while another process owns the port.

## Step 1: Install the dashboard on the loopback address

In the Arcanex Voice checkout:

```bash
DESKVOICE_DOMAIN=voz.exemplo.com.br bash install/install.sh
```

Enter the domain even though CRM Caddy provides HTTPS. The installer records it as the public
dashboard address and configures trust for the front proxy.

The installer detects that the proxy owns ports 80 and 443. It creates
`deploy/docker-compose.override.yml` with `CADDY_SITE: ":80"` and the loopback binding
`127.0.0.1:3080:80`. Check the result:

```bash
docker port deskvoice-caddy-1
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/
```

Look for `80/tcp -> 127.0.0.1:3080` and HTTP 200 or 307. The installer selects the next free port
if 3080 is occupied. `DESKVOICE_PANEL_PORT` lets you choose explicitly. Use the actual port from
`docker port` in this guide. Installer output for a proxy installed directly on the host does not
apply to the CRM's container. Follow the remaining steps for that proxy.

## Step 2: Find the CRM extension network name

In the CRM checkout, list matching network names and inspect the one you choose:

```bash
docker network ls --format '{{.Name}}' | grep '_caddy-sites$'
docker network inspect NETWORK --format '{{range .Containers}}{{.Name}} {{end}}'
```

Replace `NETWORK` with the printed name, for example `arcanex-crm_caddy-sites`. The prefix is
the Compose project name and depends on the checkout directory. Verify that CRM Caddy is in the
network. Use the `caddy-sites` network for this extension and leave the CRM's `_internal`
network for its internal services.

## Step 3: Attach Arcanex Voice Caddy to the extension network

In the Arcanex Voice checkout, use the actual network name:

```bash
DESKVOICE_PROXY_NETWORK=NETWORK bash install/install.sh
```

The installer writes `deploy/docker-compose.override.yml` and gives Arcanex Voice Caddy the
`deskvoice` alias. Use that alias in the CRM's `.caddy` file. Re-running the installer preserves
the existing data, secrets, domain, and port. The declared network survives updates and
restores. If the network does not exist, the installer stops before making changes and names
the missing network. To remove the mapping, run `DESKVOICE_PROXY_NETWORK=off bash install/install.sh`.

In the CRM's `docker-compose.prod.yml`, Caddy belongs to `internal` and `caddy-sites` and does
not declare `extra_hosts: host.docker.internal:host-gateway`. For that configuration,
`127.0.0.1` is the Caddy container's own address and `host.docker.internal` does not resolve.
To check a customized installation:

```bash
docker compose -f docker-compose.prod.yml exec caddy \
  wget -q -O- --timeout=3 http://host.docker.internal:3080/ ; echo "rc=$?"
```

If it prints `rc=0` and returns the dashboard, you can use `host.docker.internal:3080` in the
`.caddy` file. Otherwise, use the `deskvoice` alias. Editing CRM's version-controlled Compose file
to add `extra_hosts` interferes with its updater.

Check that CRM Caddy can reach Arcanex Voice before changing its proxy configuration:

```bash
docker compose -f docker-compose.prod.yml exec caddy \
  wget -q -O- http://deskvoice:80/api/v1/system/health
```

Expect JSON beginning with `{"panel":{"status":"ok"`. If it fails, fix the network before
reloading the proxy, which would otherwise return HTTP 502.

Installer output also describes attaching the proxy container to `deskvoice_internal` and
routing to `http://deskvoice-caddy-1:80`. That gives CRM Caddy access to the Arcanex Voice internal
network, including Postgres and the voice process, and requires reattaching it whenever CRM
recreates Caddy. The `caddy-sites` design connects only the proxy and its published services.
Pick one approach so you have one configuration to maintain.

## Step 4: Add the `.caddy` file

From the Arcanex Voice checkout, copy the example to the CRM extension directory. Replace
`CRM_DIRECTORY` with your CRM checkout path:

```bash
cp docs/guides/exemplos/deskvoice.caddy CRM_DIRECTORY/caddy-sites/deskvoice.caddy
```

Change the domain in the copy:

```caddyfile
voz.exemplo.com.br {
	reverse_proxy deskvoice:80
}
```

CRM Caddy already owns the HTTPS ports and has `ACME_EMAIL`. It forwards `X-Forwarded-For`,
and Arcanex Voice Caddy counts two trusted proxy hops from its private network neighbor. Arcanex
Voice Caddy handles `/voice-ws` for **Talk to the agent**. WebSocket traffic crosses the first
proxy without extra routing. Arcanex Voice also compresses responses with `zstd` and `gzip`, so
leave compression to that proxy.

Use a new `.caddy` file alongside `caddy-sites/README.caddy`. Editing tracked files such as
`README.caddy` can stop the CRM updater. The new extension file is ignored by Git.

## Step 5: Validate and reload CRM Caddy

In the CRM checkout:

```bash
docker compose -f docker-compose.prod.yml exec caddy caddy validate --config /etc/caddy/Caddyfile
docker compose -f docker-compose.prod.yml exec caddy caddy reload --config /etc/caddy/Caddyfile
```

For a single-server CRM install, use `docker-compose.single-server.yml` in the same position
that file normally appears in your installation's Compose command. Reload keeps the existing
service running if the new configuration is invalid and tells you which line failed.

## Step 6: Check the public path

1. Check that the domain returns HTTP 200 or 307:

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' https://voz.exemplo.com.br/
   ```

   The first request may wait for a certificate. On failure, check
   `docker compose -f docker-compose.prod.yml logs --tail 50 caddy`.

2. Check HTTPS reaches the actual dashboard service:

   ```bash
   curl -sS https://voz.exemplo.com.br/api/v1/system/health
   ```

3. Sign in as the owner in a browser and open **Talk to the agent**. A working dashboard alone
   does not verify the WebSocket. If voice cannot connect, check the proxy path.
4. From the Arcanex Voice checkout, run `bash install/healthcheck.sh`. **Single entry point**
   covers the dashboard and `/voice-ws` up to Arcanex Voice Caddy. The public checks in steps 1
   through 3 cover CRM Caddy as well.

## After an Arcanex Voice update

`install/update.sh` recreates Caddy when its image or configuration changes. The replacement
joins the declared extension network automatically. Inspect the network and check that
`deskvoice-caddy-1` is present:

```bash
docker network inspect NETWORK --format '{{range .Containers}}{{.Name}} {{end}}'
```

If you attached the network manually with `docker network connect`, as this guide taught
before upstream 0.11.0, run step 3 once to persist it. If the CRM was stopped and removed the
extension network, Arcanex Voice Compose cannot start its services until it returns. The updater
checks before backing up and leaves the installation unchanged when the network is missing.
Start CRM to recreate the network, then retry.

<a name="se-não-funcionar"></a>

## Troubleshooting

| Symptom | Check |
|---|---|
| The domain returns 502 | Run step 3 and make sure `docker network inspect NETWORK` lists `deskvoice-caddy-1`, and that `docker ps` shows it running |
| CRM Caddy returns 404 at the root | Match the configured domain to DNS and check the `.caddy` extension |
| No certificate | Confirm the A record and reachability on ports 80 and 443. Check CRM Caddy logs |
| The dashboard opens but Talk to the agent fails | Check that the `.caddy` file points to the alias on port `80` and read `docker logs --tail 50 deskvoice-caddy-1` |
| The dashboard was installed without a domain and the sign-in limiter sees users as one visitor | Re-run with `DESKVOICE_DOMAIN`. Proxy mode with a domain sets `TRUSTED_PROXY_HOPS=2`; without it, Caddy discards `X-Forwarded-For` |
| The installer or updater reports a missing network | Start the CRM. If the name changed, repeat step 2 and supply the current name in step 3 |

<a name="se-a-telefonia-do-crm-estiver-ligada"></a>

## When CRM telephony is enabled

The original comparison on November 14, 2026 found:

- Arcanex Voice listens on `5060/udp` for SIP and `10000-10200/udp` for audio. SIP has no port
  variable. See `bind=0.0.0.0:5060` in `deploy/asterisk/pjsip.conf.base`.
- ARCANEX CRM publishes `5060:5060/udp` and `10000-10200:10000-10200/udp` when its `asterisk`
  service is enabled with `COMPOSE_PROFILES=telefonia`. Without that profile, the container is
  absent and leaves the ports free.

With CRM telephony active, the installer refuses to proceed because `5060/udp` is taken.
`DESKVOICE_RTP_START=20000 DESKVOICE_RTP_END=20200` moves the audio range. You still need a separate
host for the second Asterisk until SIP can use a different port.

<a name="o-que-este-guia-não-cobre"></a>

## Related deployment topics

This guide covers the dashboard proxy. For the integration itself, see the
[ARCANEX CRM connector decision](../decisions/0022-conector-com-o-deskcomm-pelo-mcp.md).
WhatsApp messaging uses an optional service. See the [WhatsApp setup guide](whatsapp-por-qr-code.md)
before pairing a number used by another service.
