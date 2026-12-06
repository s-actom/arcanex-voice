<a name="0011-sem-domínio-o-painel-não-vai-para-a-internet-sem-conexão-segura"></a>

# 0011: Keep the panel local by default when there is no domain

- **Status:** Option A accepted November 12, 2026
- **Date:** November 11, 2026
- **Decision maker:** The original project owner approved before release 0.3.0, the first release with this default. The original question was "sem domínio, o painel fica só dentro do servidor e é preciso um túnel SSH para abri-lo; quem já instalou não muda; você aprova esse padrão?". Items marked **[builder]** remain open to review.
- **Origin:** Foundation installation method, `manual/11-instalacao.md` rules 3, 13, and 20. Compliance items 11.5, 11.16, 11.22, and 11.25.

<a name="contexto"></a>

## Context

On November 11, 2026, a fresh installation on the second test VPS had ports 80 and 443 free, no
domain, and `DESKVOICE_PANEL_LOCAL_ONLY=1`. The installer ignored the setting because it had only
been used behind another proxy, and the value was unvalidated there. Caddy published
`0.0.0.0:80` and installation reported `http://<IP>`. See the
[real installation record](../fundacao/instalacao-real.md).

This exposed the owner's first sign-in over public HTTP when port 80 was free. Without a domain,
the previous default let the credentials travel without encryption, including for people who
were setting up a quick test.

<a name="decisão-dono-o-padrão-sem-domínio"></a>

## Owner decision: the default without a domain

| Option | Behavior | Cost |
|---|---|---|
| **A. Loopback only** | Bind Caddy to `127.0.0.1`. The installer gives the SSH tunnel command. An operator can add a domain for HTTPS | An initial extra step for people new to SSH tunnels |
| **B. Public HTTP, with a warning** | Open `http://<IP>` when port 80 is free | First sign-in credentials travel without encryption, and the public sign-in page is exposed to scans |
| **C. Require a domain** | Stop the installer and ask for a domain | Blocks operators who want to try the product before configuring DNS |

**Recommendation and outcome.** Choose A. Keep B as an explicit opt-in. The owner approved A
on November 12, 2026. Release 0.3.0 used it for fresh installs. Reinstall and update preserve
existing exposure. Changing the variable default can reverse the decision.

**Unverified.** The project had not measured how often the tunnel stopped a first-time
installation, or whether any hosting provider blocked SSH port forwarding. No external
contributor had performed the installation on their own at this point. It also remained
unverified whether the infrastructure partner supplied a hostname already pointing to the VPS,
which might have allowed HTTPS without a customer-owned domain or a tunnel.

<a name="o-que-vale-enquanto-isso-construtor"></a>

## Implementation decisions **[builder]**

| Area | Behavior | Implementation |
|---|---|---|
| Default without a domain | Bind the panel to `127.0.0.1` regardless of whether ports 80 and 443 are free. Explain the SSH tunnel and domain setup after installation | `exposure` in `install/install.sh` |
| Local port | Use `3080` or the next free port. `DESKVOICE_PANEL_PORT` selects another. Use the same fallback behind an existing proxy. Reinstall keeps the bound port | `pick_free_port` in `install/install.sh` |
| Public HTTP by IP | Require `DESKVOICE_PANEL_PUBLIC_HTTP=yes` or an explicit affirmative answer in interactive mode after warning that passwords travel unencrypted. The historical prompt used `s` and defaulted to no | `install/install.sh` |
| Accepted values | `DESKVOICE_PANEL_LOCAL_ONLY` and `DESKVOICE_PANEL_PUBLIC_HTTP` accept only `yes`. Reject `1`, `true`, `sim`, `no`, and other values before writing files in any mode. State the accepted value | Start of `install/install.sh` |
| Incompatible options | With a domain, reject both options: Caddy needs public reachability for certificates when the ports are free, and uses only `127.0.0.1` behind another proxy. Reject `DESKVOICE_PANEL_PORT` when publishing on ports 80 and 443. Reject both exposure flags together | `install/install.sh` |
| Existing installations | Preserve exposure on reinstall or update. Keep public HTTP with a clear warning and local-only command (`DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh`). Preserve the port on a local installation | `published_exposure` in `install/_common.sh` and `install/test/16-install-proves-entry.sh` |
| Address verification | Read the advertised address from the written `docker-compose.override.yml` that Compose and the health check use. Request the health route on the published port before reporting it | `published_address` and `published_probe_url` in `install/_common.sh` |
| Readiness | For a newly created owner, sign in through the single entry point, check an authenticated route, and sign out. A rejected sign-in or unreachable local port fails installation. An unreachable public domain is a separate successful installation state. State when reinstall cannot verify sign-in without the current password | `login_probe_js` and `try_login` in `install/_common.sh` |

<a name="como-o-login-é-provado-sem-expor-a-senha-construtor"></a>

### How the installer verifies sign-in **[builder]**

The probe runs inside the panel container and calls Caddy through the same path as the single
entry point health check. `docker compose exec -T` supplies the email address and password on
standard input without displaying them or passing them as process arguments. After collecting
installer answers, remove `DESKVOICE_OWNER_PASSWORD` from the environment, keep the value in an
unexported variable, and clear it after the probe. Attempt sign-in once because the panel rate
limits the account. If it is already rate limited, report that sign-in could not be verified and
why. The probe ends the session it creates.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Treat `1`, `true`, and `sim` as equivalents to `yes` | Each adds a condition to test in every mode. A clear error tells the operator which value works |
| Make existing public HTTP installations local on reinstall or update | Would abruptly remove access through the IP address, contrary to rule 7 of `GOVERNANCE.md` |
| Use a self-signed certificate for the IP address | The browser warning encourages clicking through, and microphone access still requires a manual exception |
| Probe the panel directly, bypassing Caddy | Would not verify the path the operator uses |
| Probe sign-in with `curl` outside the containers | Escaping arbitrary passwords into shell-generated JSON is brittle. Use `curl` for the published port probe, which sends no password |

<a name="consequências"></a>

## Consequences

- A fresh installation without a domain displays `http://localhost:3080` and an SSH tunnel
  command rather than `http://<IP>`. The READMEs, first-call guide, `install/start.sh`, and
  installation skill document the default introduced here.
- If a public domain does not open because DNS is incomplete or the VPS cannot reach its own
  public address, installation exits with code zero and a separate status, originally
  "Instalado; o endereço ainda não abre". It gives the probable cause and explains that a reinstall
  is unnecessary. The internal Caddy probe still checks sign-in without verifying the certificate.
  If certificate setup prevents reaching sign-in, report a warning. A missing local response,
  rejected credentials for an owner just created, or invalid session is an installation error.
- Rejected credentials for an existing owner are a warning. The answers may not contain the
  current password on reinstall. The tunnel command uses `SUDO_USER` or the installer user.
- The port probe runs on the VPS. It verifies Compose publishing and a Caddy response. The host
  firewall may still block outside access, which the public HTTP mode makes clear.
- Behind another proxy, the operator configures the public domain. The installer reports that
  verification covered only the local port.
- The CI `install` job uses no domain, reads the published port from the generated file, and
  exercises the loopback default.
