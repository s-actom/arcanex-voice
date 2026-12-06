<a name="política-de-segurança"></a>

# Security policy

<a name="como-relatar-uma-vulnerabilidade"></a>

## Reporting a vulnerability

**Report vulnerabilities privately. Keep them out of public issues.**

[Open a private GitHub security advisory](https://github.com/s-actom/arcanex-voice/security/advisories/new).
Only the maintainers receive the report, and GitHub keeps a record of the exchange.

- **Acknowledgment** within 7 days.
- **Assessment and response** within 30 days, with a remediation plan if the maintainers confirm the issue.
- **Credit** in the published advisory if you want it.

Include the version or commit, steps to reproduce, and the impact. Leave out real third-party
personal data such as phone numbers and transcripts.

<a name="versões-suportadas"></a>

## Supported versions

Security fixes ship for the latest published release. Keep your installation up to date.

| Version | Receives fixes |
|---|---|
| Latest published release | Yes |
| Earlier releases | No |

<a name="escopo"></a>

## Scope

The project is especially interested in reports about:

- **Cross-organization data exposure.** One organization reads or changes another's data outside
  the isolation layer.
- **Panel authentication and sessions.** Sign-in without credentials, privilege escalation, or
  improper session reuse.
- **Secrets.** A trunk password, AI key, or encryption key appears in an API response, log, event,
  or backup.
- **Telephony control.** Unauthorized call origination, transfer, or listening, or external
  exposure of the Asterisk control interface.
- **Outbound calls.** Calls proceed while the policy is disabled or bypass caps, permitted hours,
  or the do-not-call list.
- **Human approval.** An agent takes an action before its required approval is granted.
- **Webhooks.** The webhook tool can reach an internal or unregistered address.
- **Installer and updater.** Commands run or files are written outside their intended scope.

The host's firewall, operating system, and SSH configuration are outside the project's scope, as
are vulnerabilities in AI or telephony providers. Use a standard issue for installer improvements
that make the defaults safer.

<a name="a-porta-de-controle-do-asterisk-nunca-é-publicada"></a>

## Asterisk control interface

Arcanex Voice uses ARI to control Asterisk calls. Access to ARI gives access to call control.

- The default installation keeps ARI on the **internal Docker network**. Keep it internal when
  changing deployment files.
- Keep AudioSocket and Postgres on the internal network as well.
- The installation exposes the panel on ports 80 and 443, SIP signaling, and the RTP audio range.

Report external access to ARI in a default installation as a vulnerability.

<a name="limites-conhecidos-desta-fundação"></a>

## Known foundation limitations

- **Organization isolation in the database.** Row-level security uses an organization value set
  by the database connection. A SQL injection flaw could undermine that isolation. Queries use
  parameters, and a repository check restricts SQL outside `packages/core`. Additional isolation
  work is on the roadmap.
- **In-memory sign-in rate limiting.** Each panel process keeps its own count. Restarting it
  resets the count.
- **Sign-in rate limiting can affect legitimate users.** The limiter allows 5 failed attempts
  per email and source in 15 minutes. A lockout at that threshold only affects that source,
  so the account holder can sign in elsewhere. The account-wide limit is 50 failures in a
  rolling hour and blocks sign-in from all sources until the oldest failure ages out. The
  limit for one source is 20 failures per email per hour, so that threshold needs failures
  across at least three sources. Addresses in the same IPv6 `/64` count as one source.
  A default SSH tunnel or a proxy that omits the client address puts everyone on one source.
  In that case, 5 failures block the account for everyone for 15 minutes, and 20 failures
  across accounts block everyone on that source. The recovery command on the VPS is
  `bash install/reset-password.sh`. See the [authentication decision](docs/decisions/0009-autenticacao.md).
- **Coverage of the SQL repository check.** The check prevents direct Postgres connections and
  unlisted uses of `withSystem`. Database row-level security handles organization isolation
  within `withOrg`.
- **CI exercises the simplest real install.** The `install` job builds images, starts an
  installation without a domain, and checks one update-agent run and the single entry point.
  Tests for updates between versions, rollback, backup, and restore use simulated Docker. They may
  miss failures specific to real Docker, such as file permissions between containers. This
  foundation record had no end-to-end proof of a panel update on a real installation.
- **An overdue task can run twice.** Recovery uses the scheduled time to identify stuck tasks.
  The foundation routines can run safely more than once. Keep new routines safe to retry.
- **Update agent authentication.** The installer generates a secret for the update agent's
  internal panel route and stores it in `deploy/.env`. Compose supplies it only to the panel.
  The agent calls the route from inside the panel container. The secret authenticates agent
  requests from within the Docker network. A caller with the secret can report a false version,
  mark a request complete, or cause a pending request to be read. The route returns a Boolean and
  cannot execute commands on the host. Anyone with host access can already read `deploy/.env`
  and run the updater. An owner or administrator with their panel password can request an update,
  which can take the installation offline for a few minutes.
- **WhatsApp QR-code pairing uses an unofficial client.** [WAHA](https://github.com/devlikeapro/waha)
  maintains the number paired in Settings as a linked device outside Meta's official API.
  WhatsApp may restrict or block the number without notice. Use a dedicated number. The linked
  device credential lives in the VPS's `waha-sessions` volume without separate encryption.
  Access to the VPS or the volume grants access to the paired device. The volume is outside the
  backup and stays on disk if the panel removes the service. The panel attempts to unlink it
  first. Check **Linked devices** on the phone. The update agent installs or removes WAHA only
  when requested in **Settings → WhatsApp**. The container runs as the image's default user
  (root inside the container), on the internal network, with its own panel and API documentation
  disabled. The third-party image is pinned by digest. A fix in the image reaches installations
  when the project updates that digest.
- **WAHA API key scope.** The installer generates `WAHA_API_KEY` in `deploy/.env`. The panel,
  voice process, and routines receive the key. WAHA stores only its hash. The key authenticates
  requests from the Docker network. The three processes share access, so a compromised process
  can act on the installation-wide WhatsApp session. The Arcanex Voice tool enforces destination
  rules, human confirmation, and per-call limits. WAHA does not enforce those tool rules. The API
  also provides access to active pairing QR codes and session controls. This version does not
  deliver incoming messages to Arcanex Voice. It has no webhook and ignores status updates, groups,
  channels, and broadcasts. The address is fixed in code, so operators cannot redirect key
  delivery through configuration. The key provides no protection from someone with host access.
- **The panel detects a disconnected WhatsApp session when an operator visits Settings.** WAHA
  does not send a disconnect notification in this version. Until the next status check, each
  failed send records the reason on its call timeline. A team alert sent over WhatsApp is marked
  failed without a panel alert.
- **The update agent can enable WAHA.** In this foundation stage, the route returns separate
  Boolean flags for a requested update and the WhatsApp service. An installation owner,
  administrator, or anyone who can write to the panel database can request that the server start
  or stop WAHA. The installer chooses the image. WAHA used about 3.2 GB of disk and 323 MiB of
  memory in upstream release 0.3.0. The request cannot change the image, command, or address, or delete
  the number's pairing. The agent requires 5 GB of free disk before downloading. It warns on low
  memory and allows the container up to 1280 MB. See the [update agent decision](docs/decisions/0010-atualizar-pela-tela.md)
  for the rules on adding response fields.
- **WhatsApp calling uses an unofficial client.** [WaCalls](https://github.com/JotaDev66/WaCalls)
  pairs the number in **Settings → WhatsApp calls** as a linked device. It implements WhatsApp
  calling through reverse engineering, outside Meta's official API. WhatsApp's terms prohibit
  automated access and provide for account suspension. A number can be blocked without notice,
  and calls and messages both stop if they use the same number. Use a dedicated number. The optional service builds locally from [pinned vendored source](deploy/wacalls/README.md).
  Source fixes reach installations when the project updates that source and rebuilds the service.
  The `wacalls-data` volume holds the pairing without separate encryption. Access to the VPS or
  volume grants access to the linked device. The volume is outside the backup and remains after
  service removal. The panel attempts to unlink first. Check **Linked devices** on the phone.
  This foundation stage covered pairing only.
- **WaCalls token scope.** The installer generates `WACALLS_API_TOKEN` and the WaCalls administrator
  username and password in `deploy/.env`. It does not display them. Only the voice process and
  WaCalls container receive the token. The panel sends requests through the voice process. Arcanex Voice
  sends the token in a header. WaCalls supports `?access_token=`, which Arcanex Voice leaves unused.
  The container publishes neither TCP nor UDP ports. The token authenticates requests from the
  internal network. A compromised voice process can use the pairing QR and session operations
  across the installation and, once call handling is available, access call operations. The
  token provides no protection from someone with host access. The update agent's third Boolean,
  `whatsappCalls`, can start or stop the version of WaCalls pinned by the installation kit. The
  agent checks for 1.2 GB of free disk before preparing the local build.
- **WhatsApp destination lookup failures.** Before sending through a paired number, Arcanex Voice asks
  WhatsApp for the destination address. If WAHA rejects the lookup itself, Arcanex Voice sends to the
  number as supplied and records the fallback on the timeline or notification. In Brazil, a
  message may fail to arrive when WhatsApp stores the number without its ninth digit.
- **Panel updates trust the repository.** The host updates to the highest published tag from its
  source repository and pulls that release's images. The repository and registry determine the
  installed code, as they do for a terminal update. The updater does not verify tag signatures.
- **Voice engine outages.** If the engine drops, the caller hears a tone and Arcanex Voice transfers
  or ends the call. A recorded fallback message remains open work.
- **Real carrier calls.** This foundation record covers simulated calls and configuration loaded
  by a real Asterisk instance. See the [README evidence table](./docs/reference/capabilities.md) for
  current proof by capability.

<a name="responsabilidade-de-quem-hospeda"></a>

## Hosting responsibilities

The person or team running an installation updates its operating system, restricts SSH access,
keeps off-host backups, and protects provider accounts.
