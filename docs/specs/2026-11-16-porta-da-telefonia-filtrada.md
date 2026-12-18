<a name="porta-da-telefonia-filtrada-a-central-só-aceita-sip-das-linhas-cadastradas"></a>

# SIP filtering by configured trunk

- **Status as of November 17.** The filter shipped on `main`. Part 1 calculates and shows allowed
  addresses without filtering (#325). Part 2 adds filtering, the SIP probe, and contract 11 (#343).
  PR #399 adjusts the trunk page for cases with filtering disabled and an empty allowed list. R14
  closed without part 3, which proposed no SIP response without a trunk and measurements M4 through
  M6. With no trunk, the PBX still rejects requests for lack of an endpoint (see section 6). Part 4,
  verifying an upgrade with a configured trunk in CI, requires a workflow change and belongs to the
  owner. The owner also owns the decision on rejecting requests when filtering is enabled and the
  list is empty. The design below predates the implementation, with contract 11 added during part 2.
- **Data:** 2026-11-16
- **Request.** The owner selected option **A** in issue #274, November roadmap item R14.
- **Origin.** um contribuidor's measurements on a real installation and PR #267. Give credit in
  `Co-authored-by` on commits reusing anything from #267 and in `CREDITS.md` and the release
  fragment.
- **Reviewed revision.** The names below were checked against `origin/main` at `ec353ad`, except
  those marked **new**.

<a name="1-problema"></a>

## 1. Problem

Compose publishes `5060/udp` and the RTP range to the internet on every installation. `ufw` does not
filter ports that Docker publishes (`docs/fundacao/ufw-e-docker.md`). In `pjsip.conf.base`,
`transport-udp` binds to `0.0.0.0:5060` without an ACL. um contribuidor measured a PBX with no trunks
responding to an external SIP request. With a configured trunk the PBX responds to any source. A
request that matches no trunk reaches the artificial endpoint and gets an authentication challenge.

PR #267 used `.env` to stop publishing the port. The review rejected it because reinstalling would
close access for operators already using a carrier, and reopening access would require editing a
file on the VPS.

<a name="2-a-decisão-de-forma-filtrar-na-central-a-partir-do-que-a-tela-já-gera"></a>

## 2. Filter on the PBX using the trunk configuration

The port stays published. The PBX uses only the file the voice process already generates from the
trunk configuration (`applyTrunks` in `apps/voice/src/trunks.ts`) to determine which sources to
allow.

- Leave `.env`, Compose, and the installer as they are and add no variables. Manage the allowed
  sources from the panel so reinstalling or updating does not modify operator choices.
- **Use an ACL per endpoint.** In each `type=endpoint` section, use the `deny` and `permit` options.
  Start with `deny` for all addresses and add one `permit` per address allowed for that trunk. The
  #325 review ruled out a global `type=acl` because it would allow one organization's carrier to
  reach another organization's trunk. The endpoint ACL runs after trunk identification. A request
  from a source allowed for trunk A that presents trunk B's `line` fails B's ACL. A request matching
  no trunk fails for lack of an endpoint because there is no `anonymous` endpoint. M1 measures the
  response.
- **Allowed trunk addresses** (**new**, calculated only by the voice process)
  - IP-authenticated trunk: the `host` and `match_extra` values as read by `readInbound`.
  - Registration trunk with an IP in `host`: that IP.
  - Registration trunk with a hostname in `host`: addresses resolved from A and AAAA records and
    from SRV targets for `_sip._udp.<nome>` if present, plus the trunk's `match_extra` values.
  - A trunk omitted from the generated file (`skipped`) has no allowed addresses. The panel already
    shows it as failed.
  - Registration trunk `match_extra` addresses are exempt from the shared-address rule. That rule
    exists because two `identify` entries using the same address make trunk identification
    ambiguous. Registration trunks use the `line` parameter for identification. Emit just one
    `permit` for a repeated ACL address.
- **Accept `match_extra` on registration trunks** for inbound ACLs, retaining the registration
  `line` for `identify`. Some carriers register through one server and deliver calls from another.
  Remove the rejections in `trunkProblem` and `requireIpModeForAddresses`. Keep `outbound_host`
  limited to IP-authenticated trunks.
- Resolve hostnames on each `applyTrunks` and every 5 minutes in the voice process. If the set
  changes, apply again. Reloading `res_pjsip` leaves calls connected. If resolution fails, retain
  the trunk's last known set and record `warn` with the reason. A DNS failure must never reduce the
  set to empty.
- **Show allowed sources on the trunk screen.** Each trunk lists the addresses it accepts calls
  from. For a hostname in `host`, show when the address set last changed (contract 4). Explain that
  if calls from the carrier stop arriving, it may be delivering from another address that the
  operator can enter under Extra addresses. The voice process alone writes the set to
  `trunks.inbound_allowed` and `trunks.inbound_resolved_at` (part 1). In part 2, save addresses from
  the hostname separately (**new**, `trunks.inbound_from_name text[] not null default '{}'`), as the
  last-known-set rule only applies there (contract 7).

<a name="o-que-é-núcleo-e-as-regras-de-produto"></a>

### Core behavior and product rules

- **Core.** Every installation with telephony publishes the port.
- **Mass dialing.** Filtering restricts inbound traffic only.
- **Impact on existing installations.** No operator action is needed for IP-authenticated trunks or
  for registration trunks whose carriers deliver from the registration address. When a carrier
  delivers from another IP, a registration trunk stops receiving calls until someone adds that
  address in the panel. This is why part 2 uses an `operator_action` fragment with instructions in
  `## Requer atenção`. Operators can make the change in the panel without SSH. As the #343 review
  found, this violates the owner's requirement, “quem já tem operadora não perde a linha” (existing
  carrier service must remain available). Contract 11 describes option 1, the owner's choice on
  November 17.

<a name="3-contrato"></a>

## 3. Contract

1. For each trunk, `renderTrunk` writes `deny=0.0.0.0/0.0.0.0`, `deny=::/0`, and one `permit=` per
   unique allowed address in that trunk's `type=endpoint` section. Canonicalize addresses as in
   `parseTrunkHost`. Omit `type=acl` from the generated file. **Isolation test** (renderer and
   `test:db`): create a trunk for each of two organizations with different addresses. Each endpoint
   has `permit` entries for only its own addresses, including when both use the same carrier
   hostname but have different resolutions over time.
2. Only an IP address or IP block can appear in `permit`, because the ACL does not resolve
   hostnames. Exclude blocks larger than `isBlockTooWide` allows from `permit`.
3. Inject hostname resolution as `resolve(name) => Promise<string[]>` so tests need no network
   access. Allow 3 s per name. A timeout counts as a failure and triggers the last-known-set rule.
4. Change `inbound_allowed` and `inbound_resolved_at` only when the set changes, following
   `setStatus` and `is distinct from`.
5. The panel reads stored addresses and does not resolve hostnames.
6. **Use the same address set as the panel** (part 2). Generate each endpoint's `permit` entries
   from `computeAllowed` (`plan.allowed`), which applies the last-known-set rule. Calling
   `allowedAddresses` directly would make the panel and filter disagree during DNS failures. Test
   that when resolution fails, `permit` matches stored `inbound_allowed`.
7. **Apply the last-known-set rule only to addresses from the hostname** (part 2, before filtering
   ships, as required by the #325 review). Store those addresses separately in `inbound_from_name`.
   The current trunk set always combines its numeric `host` and active `match_extra` with current
   DNS results or `inbound_from_name` when resolution fails. Removing an extra removes its `permit`
   on the next apply even if DNS is down. The only panel write to `inbound_from_name`,
   `inbound_allowed`, and `inbound_resolved_at` clears them in the same write when `host` or
   `auth_mode` changes. Changing extras alone preserves those columns. Replacing the carrier
   hostname with an unresolvable one therefore cannot preserve a `permit` for the old carrier. The
   migration backfills `inbound_from_name` for registration trunks with hostnames as
   `inbound_allowed` minus their `match_extra` values. Check that the values are canonical and
   canonicalize them before subtracting if needed. Test that when DNS fails, removing an extra
   removes its `permit`, changing an extra keeps the hostname addresses, and changing `host` clears
   the stored values.
8. **Leave filtering off when an active trunk's set is empty** (review requirement). If a generated
   registration trunk has never resolved its hostname, has no `inbound_from_name`, and has an empty
   current set, write neither `deny` nor `permit` and mark it `warn`. Under review adjustment B in
   `693ae02`, a registration trunk with a hostname and no hostname-derived address also stays
   unfiltered when extras exist. Filtering solely by those extras could block delivery from the
   registration server. Use `warn` to explain in the panel that filtering remains off until the
   hostname resolves because the PBX does not yet know the trunk's source addresses. Write `deny`
   only when the current calculation from `plan.allowed` permits it, without reading a stale column
   value. During an upgrade, the old generated file has no ACL and stays in use until the voice
   process applies the first calculated set at startup. Test that an empty set yields no `deny` and
   sets `warn`, that resolution then adds `deny` and `permit`, and that IP trunks always have a
   nonempty set.
9. **Limit addresses per trunk** as requested in review. `match_extra` already caps at 16
   (`apps/panel/src/server/shapes.ts`). Cap hostname-derived addresses at 16 in canonical order so
   identical queries select the same addresses. Above that limit, retain the first 16, set `warn`,
   and tell the operator to add the carrier's delivery addresses under Extra addresses. The total
   limit is 33 (`host`, 16 extras, and 16 resolved addresses). The voice process enforces it before
   writing. Test with a hostname that resolves to 20 addresses.
10. **Keep the union of addresses seen in 24 h** (review adjustment A in `693ae02`). Round-robin
    DNS returns a subset on each query. Keeping only the latest reply would make the `permit` entries
    unstable and reject legitimate calls. Keep the union of addresses seen over the last 24 h with a
    timestamp for each in `inbound_from_name_seen`. Under the 16-address cap, prioritize the latest
    answer, then the most recently seen addresses. An address expires only after 24 h of not
    appearing, and expiration pauses during a DNS outage. The panel clears `inbound_from_name_seen`
    with the other columns (contract 7). The verifier noted that after a DNS outage longer than 24 h,
    the first successful reply expires all older addresses at once. For round-robin DNS, the `permit`
    set then covers only that subset until later replies arrive. The design accepts this rare case
    because the panel shows the set.
11. **Keep existing trunks working through the upgrade.** The owner chose option 1
    on November 17 in the R14 decision request. Review found that enabling filtering during an
    upgrade would break a registration trunk whose carrier delivers from a different server. The
    `operator_action` fragment warns about the interruption but cannot prevent it. The contract
    follows.
    - Add `trunks.inbound_filter boolean not null default true` to the same migration as
      `inbound_from_name`, which was still pending. Set `false` on existing registration trunks and
      keep IP-authenticated trunks `true`. New registration trunks are `true` by default, since their
      operators see the list during setup.
    - A registration endpoint gets `deny`/`permit` only when `inbound_filter = true` and the set
      meets contract 8. With `false`, keep the existing behavior and emit neither `deny` nor
      `permit`.
    - Enable filtering immediately for IP-authenticated trunks and hide the toggle. The `host` and
      extra addresses used for identification already match the `permit` set. The stored column
      affects only registration trunks. **The effective filter is `auth_mode = 'ip'` or
      `inbound_filter = true`.** The renderer, plan, and panel read this value. Switching a
      registration trunk with filtering disabled to IP therefore enables filtering immediately.
      Switching back restores its prior column value (`true` unless someone disabled it). The
      verifier found in `563e5f5` that otherwise the trunk could switch to IP with neither filtering
      nor a toggle.
    - With `inbound_filter = false` on a registration trunk, show a warning in the accepted-addresses
      section that filtering is off and the PBX may accept its calls from any address. Ask the
      operator to confirm the displayed addresses and provide an **Enable filter** button. When
      filtering is on, show **Disable filter** so the operator can recover if the carrier uses an
      unexpected source address. The notice does not set `warn` because the trunk still works.
      Reserve `warn` for contracts 8 and 9. Provide copy in all 3 languages.
    - The button sends a trunk `PATCH` updating only `inbound_filter`, for registration trunks
      belonging to the caller's organization. Use the same authorization as other trunk writes.
      Changing `host` or authentication mode does not write `inbound_filter`. Switching to IP
      activates filtering through the effective rule above.
    - The fragment explains that existing trunks keep working. IP-authenticated trunks begin
      filtering without losing service, while registration trunks stay unfiltered until someone
      enables the filter in the panel.
    - Test that the migration disables filtering for old registration trunks and keeps it enabled for
      IP trunks. New registration trunks start enabled. With filtering disabled and a populated set,
      the endpoint omits `deny`. An organization cannot toggle another organization's trunk or toggle
      an IP trunk. A registration trunk with filtering disabled that switches to IP emits
      `deny`/`permit` (renderer and `test:db`; disable filtering **before** switching modes). The
      browser test measures `200` with the registration trunk filter disabled and `401`
      (`Not match Endpoint ACL`) once enabled.
    - **Measure before any release containing this PR**, as required in review for every option.
      Install the latest release, configure a registration trunk (the registrar may be the probe or
      an unresponsive target), and upgrade to the PR version. Check the generated file for that trunk
      (under option 1, no `deny`) and the panel display.

<a name="4-critério-de-aceite"></a>

## 4. Acceptance criteria

Verify the following.

- Configure a trunk and see the addresses it accepts calls from in the panel without opening a file.
- An address that belongs to no trunk is rejected. Measure on real Asterisk as described in section
  5.
- An address allowed for one organization's trunk cannot reach another organization's trunk.
- An address allowed for the trunk passes its ACL.
- With no configured trunk, the PBX sends no SIP response (part 3; see the limitation in section 6).
- Add an extra address to a registration trunk and verify that the PBX accepts the call from it.
- Upgrade from the latest release with an existing IP-authenticated trunk and verify that it still
  receives calls.

The following conditions fail acceptance.

- An upgrade breaks a trunk and the panel gives no reason. The panel must show allowed addresses
  before filtering begins, so part 1 precedes part 2.
- A DNS failure empties the set and disrupts a trunk.
- The ACL blocks the response to a `REGISTER` or `OPTIONS` sent by the PBX, taking the registration
  trunk offline.
- Reinstalling changes which sources the PBX accepts.
- A removed extra address stays allowed when DNS is unavailable.
- The upgrade disrupts the trunk before the voice process calculates its address set.

<a name="5-as-fatias"></a>

## 5. Implementation parts

Complete one part at a time, keeping each small enough to review in one sitting.

1. **Show allowed addresses before enabling filtering** (`new_capability`). Migrate the two columns
   and calculate the set in the voice process with injected resolution, a 5-minute clock, and the
   last-known-set rule. Accept `match_extra` on registration trunks in `trunkProblem`,
   `requireIpModeForAddresses`, and the panel field. Show accepted sources and the warning without
   changing which addresses Asterisk accepts. Test rendering and calculation for formats supported
   in the latest release: IP trunks, registration trunks with either an IP or a hostname, and use of
   `match_extra`. Test that DNS failure retains the set. Run `pnpm verify` and `pnpm test:db`.
2. **Enable filtering** (`operator_action`; credit um contribuidor in the fragment and `CREDITS.md`).
   Add `deny` and `permit` per endpoint as in contracts 6 through 9, including the
   `inbound_from_name` migration, organization isolation, the empty-set exception, and the cap. Add
   a SIP probe (**new**, `scripts/sonda-sip/`) that sends an `OPTIONS` over UDP and reports whether
   it received a response and its status. Add a browser test in `apps/panel/test/e2e/`, which
   already runs in the `install` job against the pinned Asterisk image, with no workflow change. The
   probe is rejected with no trunk, passes when its source address matches an IP trunk, and is
   rejected when the trunk uses a different address. Report measured results and actual response
   codes in the PR.
   - **M1.** Measure the PBX response to two rejected sources: one matching no endpoint and one
     matching a trunk whose `permit` set does not include that source. Expected `401` or `403` at
     design time, with no measurement. Confirm that the pinned `andrius/asterisk` image applies
     endpoint `deny` and `permit` rules.
   - **M2.** A trunk with `qualify` for an allowed address stays `online`. The ACL permits the
     response to the PBX's `OPTIONS`.
   - **M3.** Asterisk sees the sender's source IP when a request enters through the published port.
     IP-based `identify` already depends on this. Measure it on the runner and distinguish that from
     an internet test.
3. **No SIP listener without a trunk.** Move `transport-udp` out of `pjsip.conf.base` and generate
   it only when the file contains at least one trunk. Begin after measuring the following on the
   pinned Asterisk image with `module reload res_pjsip.so` through ARI, without restarting.
   - **M4.** On reload, the newly added transport starts listening.
   - **M5.** On reload, a removed transport stops listening. The kit records that a reload with
     `allow_reload=no` does not apply `bind` changes (see `install/_common.sh`).
   - **M6.** On upgrade, the new `pjsip.conf.base` with the old generated file (without a transport)
     keeps existing carriers working until the voice process rewrites the file. If it disrupts them,
     revise or drop this part.
   If M4, M5, or M6 fail, return this part to the architect. Revise acceptance from no SIP response
   without a trunk to rejection of all sources without a trunk (no matching endpoint, M1). The
   architect brings the changed acceptance criterion to the lead.
4. **Verify a real upgrade with a configured trunk.** The owner handles this because it changes CI.
   Add a step that installs the latest release, configures an IP-authenticated trunk, upgrades to
   the PR build, and runs the probe. Part 1 tests cover older trunk formats. Part 2 browser tests
   cover the PR build. Neither exercises the upgrade path.

<a name="6-o-que-fica-de-fora-e-os-limites-conhecidos"></a>

## 6. Out of scope and known limits

- **Stop publishing SIP** (option B in #274). The port remains discoverable.
- **RTP range.** Asterisk handles RTP only for an open session. This behavior stays as it is.
- **Alert on rejection.** ARI does not expose an ACL rejection, so nobody is notified. The panel
  shows allowed addresses and a warning to help prevent issues. A notification that the carrier
  tried another address requires a verified signal, such as a consumer for the Asterisk security
  log, and belongs to later work.
- **Carrier source addresses that change outside DNS.** The operator must add them in `match_extra`.
- **Round-robin DNS.** A hostname returning a different subset on each query may change the set and
  reload `res_pjsip` every 5 minutes. Reloading leaves calls connected but adds noise. Part 2 tests
  it with a real hostname. If reloads are too frequent, handle that separately.
- **Without a trunk, unmatched requests get a rejection until part 3.** The PBX still emits a SIP
  response, with no details useful to someone looking for a PBX.
- **With a configured trunk, SIP probes can still receive a response.** With per-trunk ACLs, the PBX
  rejects a source that matches no trunk because no endpoint matches, after identification (M1).
  That behavior is a consequence of keeping each `permit` set organization-scoped.

<a name="7-o-que-não-foi-medido-neste-desenho"></a>

## 7. Unmeasured at design time

- The design was written without running Asterisk. Docker was unavailable on the VPS.
- The expected ACL status code (M1), transport reload behavior (M4 and M5), and upgrade order (M6)
  come from code review and recollection of Asterisk 20 behavior. They were unmeasured.
- Whether the pinned Asterisk build applies endpoint `deny` and `permit` (M1), and whether it
  applies them before or after the authentication challenge.
- Whether `match_extra` is stored in canonical form, which affects the contract 7 migration.
- The full `install/update.sh` sequence, including the order in which it recreates the voice process
  and reloads Asterisk (M6).
- The number of installations with registration trunks whose carriers deliver from a different
  address.
