<a name="configurado-e-ainda-não-exercitado"></a>

# Foundation paths without real-world evidence

> Historical inventory of configured paths and the evidence available at the time. The initial
> snapshot was November 11, 2026 at `f018499`. It was revised that day on
> `feat/versao-fixa-e-imagens` and again after 0.2.0 using the
> [real installation record](instalacao-real.md), in the section originally called "Depois da 0.2.0".
> The review moves a path out of this inventory when execution evidence is available.

<a name="ci-e-versões"></a>

## CI and releases

| Path | Status at the recorded revision | Evidence |
|---|---|---|
| Merge queue | The branch rule enabled it, but no contribution used it. PRs #2, #3, and #4 merged through administrator bypass | `gh run list` showed no `merge_group` run |
| Independent review | The branch rule required it. The three PRs merged while review was pending and the author performed the merge | `gh pr list` |
| Welcome (`welcome.yml`) | Triggered four times. Each job was skipped because the PR came from the same repository. No comment had been posted to a fork PR | `gh run list` |
| CI upgrade step | Skipped before the first release. After 0.1.0 appeared on November 11, 2026, no subsequent PR had yet exercised it at this checkpoint | `.github/workflows/ci.yml` |
| Release creation (`release.yml`) | Phase 2 ran for 0.1.0. It recognized the merge of `release/0.1.0`, created an annotated tag on `main`, and triggered publication. The release PR for 0.1.0 was opened manually with the workflow's steps because Actions lacked permission to open PRs. In 0.2.0 the first phase opened the release PR for the first time. PR-triggered checks showed `action_required`; branch-triggered CI attached its passing `ready` check to the commit | `gh run view 43082922051` for 0.1.0 and [installation evidence for 0.2.0](instalacao-real.md) |
| Image publishing (`publish-image.yml`) | The workflow built and published all three amd64 images in 0.1.0 and ran end to end without intervention in 0.2.0. No rerun had overwritten a published tag | `gh run view 43082962811` |
| arm64 images | The workflow in [0017](../decisions/0017-imagens-para-amd64-e-arm64.md) publishes a `linux/amd64` and `linux/arm64` index for each image, using a native GitHub ARM runner and `docker buildx imagetools create`. At this checkpoint, the new publishing workflow had yet to run, and the repository had not used `ubuntu-24.04-arm` | `build (arm64)` and `merge` jobs in `publish-image.yml` |
| `stable` channel | Removed the promotion job. Installation discovers releases from repository tags | `publish-image.yml` |
| GitHub release after image publishing | For 0.1.0, publication skipped while packages were private. After they became public, rerunning just the failed jobs published the release. Packages stayed public for 0.2.0, and the release published automatically | `gh release view v0.1.0` and [installation evidence for 0.2.0](instalacao-real.md) |
| Reject a tag outside `main` | The accepting path ran on the 0.1.0 tag from `main`. The rejection path had yet to run on a runner | `probe` job in `publish-image.yml` |
| Single source for the image name | Runner published 0.1.0 at the address declared in `deploy/images.env` | `gh run view 43082962811` |
| Anonymous image pulls | `verify-public` failed while 0.1.0 packages were private, described the remedy, and passed after the owner made them public. Both test VPSs pulled all three images without signing in | `gh run view 43082962811` |

<a name="instalação-e-operação"></a>

## Installation and operations

| Path | Status at the recorded revision |
|---|---|
| Interactive terminal install | Only the noninteractive path ran on a real VPS |
| Install on a newly provisioned server | On November 12, 2026, the one-line entry stopped at step 1 on a dedicated AlmaLinux 9.8 test VPS because the operating system was not accepted. The 0.3.0 install required `--force` and manually starting Docker. No clean, unattended one-line run had been recorded. See [installation evidence](instalacao-real.md) |
| AlmaLinux 9 and automatic Docker startup | On the same VPS, the branch for PR #51 accepted AlmaLinux and started an intentionally stopped Docker service. It stopped as expected at the version guard. The rest of the install did not run |
| Install Docker through `get.docker.com` on AlmaLinux or Rocky | Unexercised. A November 12 source read at `SCRIPT_COMMIT_SHA=8ad27bd` found that `alma` and `rocky` used the Docker repository and `dnf`. Exercise this on a clean VPS before relying on it |
| Rocky Linux 9 | No recorded installation |
| Active `firewalld` and SELinux in Enforcing mode | Unexercised on a real VPS. The installer reports those conditions as unverified |
| VPS from another provider | No recorded installation |
| ARM install using a published image | Unexercised on a real ARM VPS. The installer and updater check whether the version's index contains `linux/arm64`. Earlier releases without an ARM image stop and show `--build`. `install/test/13-version.sh` exercises both results with mock `curl` and Docker. A manual ghcr.io check used 0.10.1, whose index was amd64-only |
| Main `install.sh` workflow, including account creation | Ran on real installations. The `install` CI job in `.github/workflows/ci.yml` builds the commit's images with `--build` and starts services without a domain. `install/test/11-install-entry.sh`, `13-version.sh`, and `16-install-proves-entry.sh` use mock Docker |
| Install published images | Verified on November 11, 2026. A second shared x86_64 VPS with 8 GB of RAM and Ubuntu 22.04 installed 0.1.0 through the one-line entry in 67 seconds from `curl` to responding services. It cloned the tag, pulled three images without a login, and passed the health checks |
| Installation writes the version number | The earlier checkpoint covered only fake Docker and Git before any published version. No real install had written a version at that point |
| Error when a release's image cannot be pulled | Same checkpoint. No real VPS displayed this error |
| Move an installation from `stable` to a version number | Same checkpoint. The only existing real installation was on `stable` with locally built images |
| Minimum system size | Unmeasured. Tested on an 8 GB VPS. Six idle containers used about 320 MiB on the second VPS running the published 0.1.0 images. Idle consumption is not a minimum sizing measurement |
| `update.sh` | The [installation record](instalacao-real.md) covers a real version upgrade and the 0.1.0-to-0.2.0 bridge on two test VPSs. They ran `update.sh --yes` twice. The first run backed up, pulled 0.2.0, and applied a migration. The second recreated the panel and scheduled the systemd timer. `--resume` had not run on a real VPS because 0.1.0 did not support it |
| Update agent | On both test VPSs it reached the panel less than two minutes after the second run. Health showed "Agente de atualização: ok". A requested update from an affirmative panel response had yet to run |
| Update screen | An interface test opened the settings page and checked that it showed the running version. Nobody had clicked the update button in a browser at this point |
| Caddy restart on the second `update.sh` run, and health warning when the panel rejects the agent route | Tested with mock Docker only. The original issue occurred on test VPSs and was resolved by restarting Caddy manually |
| `DESKVOICE_PANEL_LOCAL_ONLY` with 80/443 free, loopback-only by default without a domain, and `DESKVOICE_PANEL_PUBLIC_HTTP` | Tested with mock Docker. On the real VPS where the operator had set the first option, it was ignored, which prompted the change |
| Real sign-in after the installer or `reset-password.sh` | Probed a mock HTTP server and tested scripts with mock Docker. A real panel was unexercised |
| Automatic rollback | Tested with mock Docker only |
| Backup and restore | Tested with mock Docker. The README reported a manual check against real Postgres without a saved record |
| `reset-password.sh` | Tested with mock Docker and a database test. No real server run |
| `diagnose.sh` | Same verification as the preceding item |
| Existing proxy on ports 80/443 | Covered by dry-run testing, with no captured real host run |

<a name="produto"></a>

## Product behavior

| Path | Status at the recorded revision |
|---|---|
| Receive a carrier call over SIP | No real call |
| Transfer to a person | No real carrier transfer |
| Agent-initiated outbound call | No real carrier call |
| Browser call | A test client played recorded speech to a real engine. A browser microphone had yet to be used |
| Route `/voice-ws` through project Caddy | Reported working on the real installation on November 11, 2026, through the single entry point. The operator reported the result. The [installation record](instalacao-real.md) then contained only the earlier call, which predated that entry point. The health check gained the historical row "Entrada única" |
| Route `/voice-ws` through Nginx, Traefik, or another Caddy | Unverified. The single-entry health check reaches only the product's own port |
| Dashboard on a domain with automatic HTTPS | Unverified on a real VPS. The only recorded install at this point lacked a domain |
| OpenAI Realtime | The [installation record](instalacao-real.md) documents one test-client conversation at 14:45. No voice call followed the upgrades to 0.1.0 or 0.2.0 |
| Gemini Live | Used a mock server. No real API key run |
| Real-engine cost | No record of what the screen displayed for the real conversation |
| WhatsApp through a connector | No real connector run |
| Webhook to a real receiver | Unexercised |
| Dashboard in English and Spanish | The README recorded browser review in Brazilian Portuguese. Interface tests used only `pt-BR` |
| Dashboard interface tests (`apps/panel/test/e2e`) | Cover sign-in, fresh-install settings and inbound concurrency, simulated calls, issuing and revoking invites, confirmation before removing a do-not-call entry, and the nine health rows including routines, update agent, and voice to Asterisk. On November 12, 2026 they passed on a development machine without Docker, with a built panel started by `next start`, the voice process, and temporary Postgres. A deliberate break failed each test. The tests first ran in CI under `install` in the same PR. The development machine lacked Asterisk. The voice-to-Asterisk row and warning rather than failure summary were to be checked in CI. Stopping the real routines process failed its check. Still missing browser coverage: other destructive confirmations (agent, line, number, engine key, connector, webhook, and teammate), accepting an invite, changing the password, Talk to the agent (microphone required), WhatsApp installation and pairing, and dashboard updates |
| Multiple organizations in one installation | Database tests only |
