<a name="o-ufw-não-filtra-as-portas-que-o-docker-publica"></a>

# UFW and Docker-published ports

> On November 13, 2026, um contribuidor measured this on a third-party production VPS running Ubuntu,
> Docker 29.1.3, and `ufw`. The results answer issue #52. The kit's `ufw` rules for `5060/udp`
> and the RTP range do not affect those ports because Docker publishes them.
>
> The host address is shown as `<IP-DA-VPS>`. The check-host report links were removed because they
> reveal the address of a third-party production machine.

<a name="a-pergunta"></a>

## Question

`deploy/docker-compose.yml` publishes `5060:5060/udp` and the RTP range through `ports:`. The
installer offers `ufw allow` for both in the `DESKVOICE_APPLY_UFW` block in `install/install.sh`.
It warned that "sem elas a ligação pode ficar muda". Docker's documentation
(`packet-filtering-firewalls.md`) says Docker handles published ports outside `ufw`. The
experiment tests those two accounts.

<a name="o-experimento"></a>

## Experiment

The machine had `ufw` enabled with `Default: deny (incoming)` and `deny (routed)`.

| Listener | Port | Publication |
|---|---|---|
| Container (`node:22-alpine`, HTTP and UDP echo) | `48080/tcp` and `48506/udp` | `docker run -p 48080:80 -p 48506:9999/udp` |
| Host (`python3 -m http.server`, UDP echo) | `48081/tcp` and `48085/udp` | Listens directly on the host |

[check-host.net](https://check-host.net) opens TCP connections from three machines outside the VPS
and returns connection times. Available locations include Germany, the United States, and Japan.
The UDP measurements used a namespace with `veth`. See "Unverified items".

<a name="como-repetir"></a>

### Test procedure

```bash
# 1. o contêiner publicado (porta alta, nada a ver com a telefonia de produção)
docker run -d --name dk-probe -p 48080:80 -p 48506:9999/udp node:22-alpine node /app.js

# 2. a sonda externa: pede e depois recolhe o resultado dos três nós
curl -s -H 'Accept: application/json' \
  'https://check-host.net/check-tcp?host=<IP-DA-VPS>:48080&max_nodes=3'
# {"nodes":{...},"ok":1,"permanent_link":"https://check-host.net/check-report/<id>","request_id":"<id>"}
curl -s -H 'Accept: application/json' 'https://check-host.net/check-result/<id>'
# {"de2.node.check-host.net":[{"address":"<IP-DA-VPS>","time":0.089737}], ...}

# 3. o controle: o host escutando, sem Docker no meio
python3 -m http.server 48081 --bind 0.0.0.0 &

# 4. o lado de fora emulado, para o UDP (o check-host não sonda UDP)
ip netns add fora
ip link add veth-dk type veth peer name veth-dk.ns
ip link set veth-dk.ns netns fora
ip addr add 10.99.99.1/24 dev veth-dk && ip link set veth-dk up
ip netns exec fora ip addr add 10.99.99.2/24 dev veth-dk.ns
ip netns exec fora ip link set veth-dk.ns up && ip netns exec fora ip link set lo up
ip netns exec fora ip route add default via 10.99.99.1
ip netns exec fora python3 -c 'import socket,sys;s=socket.socket(2,2);s.settimeout(2.5);
s.sendto(b"probe",("<IP-DA-VPS>",48506));print(s.recvfrom(2048))'

# 5. o que fecha a porta, no TCP e no UDP
iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctorigdstport 48080 --ctdir ORIGINAL -j DROP
iptables -I DOCKER-USER 1 -p udp -m conntrack --ctorigdstport 48506 --ctdir ORIGINAL -j DROP
ip netns exec fora python3 sonda.py udp <IP-DA-VPS> 48506
iptables -D DOCKER-USER -p tcp -m conntrack --ctorigdstport 48080 --ctdir ORIGINAL -j DROP
iptables -D DOCKER-USER -p udp -m conntrack --ctorigdstport 48506 --ctdir ORIGINAL -j DROP
```

`/app.js` is a 15-line server that uses `http.createServer(...).listen(80)` and
`dgram.createSocket("udp4")` to echo datagrams on port 9999. The 20-line `sonda.py` TCP and UDP
client uses a `timeout` of 3 seconds and prints `ABERTO` or `FECHADO`. Cleanup uses
`docker rm -f dk-probe`, `ip netns del fora`, `kill` for the `http.server` process,
`ufw delete` for each rule added, and `iptables -D` for each rule in `DOCKER-USER`.

<a name="1-sem-regra-nenhuma-o-contêiner-já-está-aberto"></a>

### 1. The published container is reachable with no rule

```
$ ufw status | head -3
Status: active
Default: deny (incoming), allow (outgoing), deny (routed)

$ python3 check-tcp.py <IP-DA-VPS>:48080     # 3 nós externos
de2.node.check-host.net: ABERTO 0.090s
si1.node.check-host.net: ABERTO 0.111s
us5.node.check-host.net: ABERTO 0.009s
```

The port has no rule and `ufw` denies incoming traffic by default. The port is still reachable
from the internet.

<a name="2-uma-regra-negando-explícita-não-fecha"></a>

### 2. An explicit deny leaves the published port reachable

```
$ ufw deny 48080/tcp
Rule added
Rule added (v6)
$ ufw status | grep 48080
48080/tcp                  DENY        Anywhere
$ iptables -S ufw-user-input | grep 48080
-A ufw-user-input -p tcp -m tcp --dport 48080 -j DROP
```

```
$ python3 check-tcp.py <IP-DA-VPS>:48080     # 3 nós externos
ch1.node.check-host.net: ABERTO 0.102s
rs1.node.check-host.net: ABERTO 0.127s
us1.node.check-host.net: ABERTO 0.061s
```

The `DROP` rule appears in `ufw-user-input` and leaves reachability unchanged. UDP behaves the
same way.

```
$ ufw deny 48506/udp
$ ip netns exec fora python3 udp.py <IP-DA-VPS>:48506
RESPOSTA de <IP-DA-VPS>:48506 -> ok-udp
```

The UDP response carries the public address. Docker translated the destination through DNAT, so
the packet followed the normal published-port path to the container.

<a name="3-o-controle-quando-quem-escuta-é-o-host-a-regra-funciona"></a>

### 3. The host listener follows the UFW rule

The host, process, and port stay the same between measurements. Only the rule changes.

```
$ ufw deny 48081/tcp      → python3 check-tcp.py ...:48081
de2.node.check-host.net: FECHADO (Connection timed out)
ir8.node.check-host.net: FECHADO (Connection timed out)
jp1.node.check-host.net: FECHADO (Connection timed out)

$ ufw allow 48081/tcp     → python3 check-tcp.py ...:48081
il2.node.check-host.net: ABERTO 0.159s
it2.node.check-host.net: ABERTO 0.094s
us4.node.check-host.net: ABERTO 0.028s
```

`ufw` filters the host listener. The Docker-published port bypasses that path.

<a name="4-ufw-route-deny-também-não-fecha"></a>

### 4. The published port remains reachable with `ufw route deny`

```
$ ufw route deny proto udp to any port 48506
$ iptables -S ufw-user-forward | grep 48506
-A ufw-user-forward -p udp -m udp --dport 48506 -j DROP
$ ip netns exec fora python3 udp.py <IP-DA-VPS>:48506
RESPOSTA de <IP-DA-VPS>:48506 -> ok-udp
```

Docker's `FORWARD` chain rules (`DOCKER-USER`, `DOCKER-FORWARD`) run before `ufw-*-forward`
and take the published traffic before it reaches the `ufw` route rule.

<a name="5-o-que-fecha-a-porta"></a>

### 5. Filtering the original destination port

```
$ iptables -I DOCKER-USER 1 -p tcp -m tcp --dport 48080 -j DROP
$ iptables -L DOCKER-USER -v -n
 pkts bytes target     prot opt in     out     source               destination
    0     0 DROP       tcp  --  *      *       0.0.0.0/0            0.0.0.0/0            tcp dpt:48080
$ python3 check-tcp.py <IP-DA-VPS>:48080
ca1.node.check-host.net: ABERTO 0.069s
id1.node.check-host.net: ABERTO 0.244s
ro1.node.check-host.net: ABERTO 0.124s
```

By the time the packet reaches `FORWARD`, Docker has translated its destination to the container
port (`80`). A rule matching `--dport 48080` leaves the packet counter at zero and the port
reachable. The working rule checks the connection's original destination port.

```
$ iptables -D DOCKER-USER -p tcp -m tcp --dport 48080 -j DROP
$ iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctorigdstport 48080 --ctdir ORIGINAL -j DROP
$ python3 check-tcp.py <IP-DA-VPS>:48080
hu1.node.check-host.net: FECHADO (Connection timed out)
pl1.node.check-host.net: FECHADO (Connection timed out)
rs1.node.check-host.net: FECHADO (Connection timed out)
```

<a name="6-o-udp-que-é-o-protocolo-da-telefonia"></a>

### 6. UDP, the telephony transport

The kit publishes `5060/udp` and the RTP range. The UDP checks used the same machine, high-numbered
ports, `ufw` with `deny (incoming)` and `deny (routed)`, and probes from a namespace with `veth`.

```
$ ufw deny 48506/udp
$ iptables -S ufw-user-input | grep 48506
-A ufw-user-input -p udp -m udp --dport 48506 -j DROP
$ [netns] sonda.py udp <IP-DA-VPS> 48506
UDP <IP-DA-VPS>:48506 ABERTO -> ok-udp de <IP-DA-VPS>:48506

$ ufw route deny proto udp to any port 48506
$ iptables -S ufw-user-forward | grep 48506
-A ufw-user-forward -p udp -m udp --dport 48506 -j DROP
$ [netns] sonda.py udp <IP-DA-VPS> 48506
UDP <IP-DA-VPS>:48506 ABERTO -> ok-udp de <IP-DA-VPS>:48506
```

The `ufw` input and route rules leave the published UDP port reachable. Matching the translated
port incorrectly in `DOCKER-USER` also leaves it reachable.

```
$ iptables -I DOCKER-USER 1 -p udp -m udp --dport 48506 -j DROP
$ iptables -L DOCKER-USER -v -n | head -4
 pkts bytes target     prot opt in     out     source               destination
    0     0 DROP       udp  --  *      *       0.0.0.0/0            0.0.0.0/0            udp dpt:48506
$ [netns] sonda.py udp <IP-DA-VPS> 48506
UDP <IP-DA-VPS>:48506 ABERTO -> ok-udp de <IP-DA-VPS>:48506
$ iptables -L DOCKER-USER -v -n | head -4     # o contador continua em zero
    0     0 DROP       udp  --  *      *       0.0.0.0/0            0.0.0.0/0            udp dpt:48506
```

Matching the original destination closes the UDP port. The rule's packet counter confirms the match.

```
$ iptables -D DOCKER-USER -p udp -m udp --dport 48506 -j DROP
$ iptables -I DOCKER-USER 1 -p udp -m conntrack --ctorigdstport 48506 --ctdir ORIGINAL -j DROP
$ [netns] sonda.py udp <IP-DA-VPS> 48506
UDP <IP-DA-VPS>:48506 FECHADO (TimeoutError: timed out)
$ [netns] sonda.py udp <IP-DA-VPS> 48506      # 2ª tentativa
UDP <IP-DA-VPS>:48506 FECHADO (TimeoutError: timed out)
$ iptables -L DOCKER-USER -v -n | head -4
    2    66 DROP       udp  --  *      *       0.0.0.0/0            0.0.0.0/0            ctorigdstport 48506 ctdir ORIGINAL
$ [netns] sonda.py tcp <IP-DA-VPS> 48080      # a porta vizinha, mesma máquina: segue aberta
TCP <IP-DA-VPS>:48080 ABERTO
```

As with TCP, Docker's `DNAT` rule has already changed the destination port before `FORWARD`.

```
$ iptables -t nat -S DOCKER | grep 48506
-A DOCKER ! -i docker0 -p udp -m udp --dport 48506 -j DNAT --to-destination 172.17.0.16:9999
```

The control uses a UDP echo listener on the host itself (`48085/udp`), with the same probe and
machine. It checks the behavior of `ufw` on a host listener.

```
$ ufw deny 48085/udp  →  [netns] sonda.py udp <IP-DA-VPS> 48085
UDP <IP-DA-VPS>:48085 FECHADO (TimeoutError: timed out)

$ ufw allow 48085/udp →  [netns] sonda.py udp <IP-DA-VPS> 48085
UDP <IP-DA-VPS>:48085 ABERTO -> ok-udp-host de 10.99.99.1:48085
```

<a name="7-nem-o-próprio-host-é-protegido"></a>

### 7. A local connection also reaches the published port

```
$ curl -s -m 5 http://<IP-DA-VPS>:48080      # com ufw deny 48080/tcp no lugar
ok-tcp
```

<a name="conclusão"></a>

## Conclusion

| Port | Kit rule or `ufw deny` | Result |
|---|---|---|
| Published by Docker | Yes | Reachable from the internet |
| Host listener | Yes | Filtered |
| Published by Docker, connection from the host | Yes | Reachable from the host |

The kit's `ufw` rules leave Docker-published ports unchanged. Operators may think a port is closed
when it remains reachable. Use the VPS provider's firewall or a `DOCKER-USER` rule matching
`--ctorigdstport`. The measurements cover TCP in section 5 and UDP in section 6.

<a name="e-o-firewalld"></a>

## Behavior with `firewalld`

The November 13, 2026 measurement used a VPS dedicated to ARCANEX Voice with AlmaLinux 9.8, Docker
29.9.3, `iptables` 1.8.10 (nf_tables), and `firewalld` 1.3.4 with the default `public` zone
(issue #52). The UDP probe came from a different machine on another network. It tested a container
published with `-p 48506:9999/udp` and a host process on 48507/udp.

| Condition | Container (48506/udp) | Host (48507/udp) |
|---|---|---|
| `firewalld` stopped | Responds | Responds |
| `firewalld` active, ports absent from `public` | **Responds** | No response |
| `firewalld` active, `reject` rich rule in `public` | **Responds** | No response |
| `firewalld` stopped again | Responds | Responds |

With `firewalld` active, the Docker bridges belong to the `docker` zone and the network interface
belongs to `public`. The published telephony ports match the container echo in all three
conditions. The host zone filters host listeners and leaves Docker-published ports reachable, even
with an explicit `reject`. The installer reports this behavior and does not run `firewall-cmd`.

<a name="a-regra-no-docker-user-com-o-firewalld-ativo-o-reload-e-o-reinício"></a>

### `DOCKER-USER` with `firewalld` active, after reload, and after reboot

The November 15, 2026 measurement used the same VPS (AlmaLinux 9.8, Docker 29.9.3, `iptables`
1.8.10 nf_tables, `firewalld` 1.3.4, and zone `public`). The reviewer started `firewalld` manually
after Docker and left it disabled at boot. An external machine on another provider's network ran
`curl -m 6` against a test container published with `-p 48080:80/tcp`. The section 5 rule was
`iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctorigdstport 48080 --ctdir ORIGINAL -j DROP`.

| Condition | 48080/tcp from outside |
|---|---|
| `firewalld` active, rule absent | Responds |
| `firewalld` active, rule installed | **Closed** (the rule counter increases with each probe) |
| Immediately after `firewall-cmd --reload` | **Responds for about 4 seconds**, then closes |
| After a machine reboot | Responds because `DOCKER-USER` comes back empty |

- **The rule closes the port with `firewalld` active.** `firewalld` creates its own
  `inet firewalld` table. The `DOCKER-USER` rule stays listed and its counter increases.
- **Each `firewall-cmd --reload` briefly reopens the port.** With probes once a second, the port
  responded from 01:23:42 to 01:23:45 UTC and closed at 01:23:46. The rule remained listed.
  Docker may have been rebuilding its chains after the reload. Internal timing was unmeasured.
- **A manually inserted rule is lost on reboot.** An `iptables -I` rule lasts until shutdown.
  `DOCKER-USER` came back empty and the port responded. The next section covers how the kit now
  recreates the rule at boot.
- ARCANEX Voice services recovered on reboot. Health checks passed and WhatsApp calling reconnected
  within seconds.

<a name="a-regra-que-sobrevive-ao-reinício-do-jeito-que-o-kit-faz"></a>

### How the kit reapplies its rule after reboot

The kernel starts `DOCKER-USER` empty at boot. Docker 29.9.3 kept the chain intact across its own
service restart in the November 18, 2026 measurement below. `install/docker-user.sh` uses
`iptables -I` and installs the systemd unit `deskvoice-docker-user.service` with
`After=docker.service` and `PartOf=docker.service`. Systemd runs the script after Docker at boot and
on Docker service restarts. The script checks rules before inserting them. It restores only missing
rules, reports "já estava fechada" for an existing rule, leaves no duplicates when rerun, and
reopens ports removed from the list.

`apply` enables and activates the service immediately with
`systemctl enable --now --no-block`. `PartOf` restarts only an active unit. This covers a Docker
restart between `apply` and the next boot. `--no-block` keeps the service from waiting on itself
when it runs `apply`. With no ports, `apply` runs `systemctl disable --now` before deleting the
unit file, so the unit does not remain in systemd memory.

The installer manages persistence. The rules belong to Docker's chain, and the kit already uses
systemd for its update-agent timer. The `firewalld` direct rule
(`firewall-cmd --permanent --direct --add-rule ...`) was unmeasured and left out of the kit.

The upper tables cover the rule, and the second table below records a machine reboot on November
18, 2026. `bash install/test/run.sh` uses simulated `iptables` and `systemctl` to cover repeated
application, an empty chain, rule restoration by the service, activation by `apply`, deactivation
before deletion, and `--dry-run` with no changes. The several-second window after
`firewall-cmd --reload` remains. The rule stays listed throughout while Docker rebuilds its chains.

The kit installs two versions of the rule per port, one for each Docker bridge family. These are
`docker0` and Compose's `br-*` networks, which include ARCANEX Voice's network.

```
-o docker+ -p tcp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5061 --ctdir ORIGINAL -j DROP
-o br-+ -p tcp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5061 --ctdir ORIGINAL -j DROP
```

`DOCKER-USER` sees both container traffic directions. By itself,
`--ctorigdstport N --ctdir ORIGINAL` also matches a connection that a container opens to an
external host on port `N`. Blocking `5061/tcp` that way would break Asterisk's SIP-TLS connection
to the carrier. Blocking `5060/udp` that way would prevent registration with a provider on port 5060.

The rules use the outgoing interface to distinguish the directions. Incoming traffic reaches the
container bridge (`-o`) through published-port `DNAT` or directly by routing to the container IP.
Container-initiated connections leave over the external interface and replies come back in the
`REPLY` direction, so the incoming rule matches neither. Intra-network traffic between containers
is bridged, and `! --physdev-is-bridged` excludes it.

The design also considered other matches.

- A single `--ctstate DNAT` rule leaves packets directly routed to a container IP outside its scope.
- Excluding traffic that enters Docker bridges with `! -i br-+ -o br-+` or `RETURN` for
  `-i br-+` would also exempt traffic arriving over a similarly named host bridge, such as
  `br-algo` (libvirt, LXD, or a manually configured network). The `RETURN` would skip later
  rules for container egress, including rules written by other administrators.
- Recording individual Docker bridge names at apply time becomes stale when the network is recreated.
  The service reapplies rules at boot and Docker restarts.
- External interface names vary across machines, so `-i eth0` is not portable.

Known limits of these rules follow.

- **Fail closed.** When the host's external interface is itself a bridge named `docker*` or `br-*`,
  container egress to a blocked port is also blocked. Ingress stays blocked. The old rule blocked
  such egress on every host.
- **Remains open.** A custom Docker bridge name (`com.docker.network.bridge.name`) outside
  `docker*` and `br-*` is outside these rules. ARCANEX Voice's Compose network uses the default name.
- **Hairpin traffic fails closed.** With Docker's `userland-proxy` disabled, a container connection
  to the host's public IP on a blocked port routes back into the bridge and is blocked. Ingress
  stays blocked. This case was unmeasured because the test used `userland-proxy`.
- **`br_netfilter`.** The rule can load this module because `-m physdev` requests `xt_physdev`
  from the kernel, including through `iptables-nft`. On November 18, 2026, the initial
  `physdev` rule loaded the module with `bridge-nf-call-iptables=1`. Applying an empty port list
  left it loaded. Bridged container traffic then travels through `FORWARD` and `conntrack`
  until reboot. The service loaded the module again at boot in the second test below. Health checks
  were unchanged on the dedicated ARCANEX Voice VPS because Docker bridges had their `ACCEPT`
  rules. On a host with a non-Docker bridge such as libvirt or LXD, its guest traffic could hit
  Docker's `DROP` forward policy. That case was unmeasured. `physdev` prevents the block from
  affecting traffic between containers on the same network while the module is loaded. The
  reviewer measured that behavior with TCP.
- **Manual unloading of `br_netfilter`.** Run `rmmod br_netfilter` or reboot.
  `modprobe -r br_netfilter` also unloads the `bridge` module, which stops Docker networks until
  `systemctl restart docker`. Removing it that way interrupted Docker networking for about
  two minutes on the test VPS.

If an older rule is present from a manual procedure or a test version of the script, the script
installs the new rules before it removes all copies of the old one. It reports the change during
manual application and at boot.

The tables in sections 5 and 6 and the `firewalld` table tested the earlier rule without interface
matches. The November 18, 2026 test from 02:47 to 02:52 UTC measured the new rule on a test VPS
at `5a6bb00` from PR #426. It used `iptables` 1.8.10 (nf_tables), kernel 5.14.0 (el9_8), Docker
29.9.3 without `daemon.json`, active `userland-proxy`, inactive `firewalld`, and initially
unloaded `br_netfilter`. A server on a test `br-*` network published `48080/tcp` and
`48506/udp`. A client ran on the same network.

| Condition | Result |
|---|---|
| External `48080/tcp` and `48506/udp`, rule absent | Respond |
| Same ports from outside with rule | **No response**. The `br-+` rule counter increased (13 TCP packets, 1 UDP packet). |
| Container to an external host on `48080/tcp`, rule installed | Passes |
| Containers on the same network on `48080/tcp`, `br_netfilter` loaded | Passes |
| `apply` for both ports | 4 rules (port × bridge). Service written and enabled. |
| Second `apply` | No duplicates |
| `apply` with no ports | Reopens ports, empties the chain, removes the service. `br_netfilter` stays loaded. |
| 0.35.0 health check with `br_netfilter` loaded | Unchanged |

The reviewer tested machine and Docker restarts with the service on the same VPS on November 18,
2026, from 19:18 to 19:24 UTC
([second run on PR #426](https://github.com/s-actom/arcanex-voice/pull/426#issuecomment-6989139786)).
The run used 0.37.1, Docker 29.9.3, kernel 5.14 (el9), inactive `firewalld`, and initially unloaded
`br_netfilter`. The reviewer probed a container on `br-*` publishing `48080/tcp` and
`48506/udp` from inside and outside.

| Step | From outside | `DOCKER-USER` |
|---|---|---|
| `apply 48080/tcp 48506/udp` | **No response** on either port | 4 rules |
| `systemctl restart docker`, service enabled but inactive | No response | Same 4 rules. Docker kept the chain. |
| Machine reboot | **No response** | Same 4 rules, restored by the service on startup. |
| `systemctl restart docker`, service active | No response | Same 4 rules. `PartOf` started the service, which reported "já estava fechada". |
| `apply` with no ports | n/a | Empty. The unit file disappeared but systemd retained "active (exited)". The script now stops the unit before deleting it. |

The health check was unchanged and the container answered from inside throughout. In this round,
`apply` left `br_netfilter` unloaded. The module was loaded after reboot with the service. The
review did not establish why `apply` loaded it only in the first round.

Unmeasured cases include Docker versions that clear the chain on restart, immediate unit
activation by `apply` through `enable --now` (added after this round), traffic on `docker+`
(counter stayed at 0), hairpin traffic (`userland-proxy` was enabled), traffic routed directly to
a container IP, outbound UDP, UDP between containers, IPv6, active `firewalld`, and hosts with a
non-Docker bridge or external traffic on a `br-*` bridge. For these cases the evidence is the
analysis above and `bash install/test/run.sh`, which checks which packets match the written rules.

A port uses `porta` or `min:max` followed by `/tcp` or `/udp`, the same syntax as `ufw`.

```
# numa VPS com o Docker publicando 5061/tcp, por exemplo
$ bash install/docker-user.sh apply 5061/tcp
  ✓ porta fechada: 5061/tcp
  ✓ regra reposta no boot e ao reiniciar o Docker (deskvoice-docker-user.service)

$ bash install/docker-user.sh apply 5061/tcp      # de novo: não duplica
  já estava fechada: 5061/tcp

$ bash install/docker-user.sh show
  -o br-+ -p tcp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5061 --ctdir ORIGINAL -j DROP
  -o docker+ -p tcp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5061 --ctdir ORIGINAL -j DROP
  no boot, o serviço repõe: 5061/tcp

$ bash install/docker-user.sh apply              # sem portas: reabre e apaga o serviço
```

The installer runs the script when `DESKVOICE_DOCKER_USER_DROP` is set. It leaves ports open
without that option. Blocking `5060/udp` stops incoming calls that use this port.

On a VPS where SSH uses a port other than 22, the default `public` zone of `firewalld` permits
the `ssh` service on port 22. Before enabling the firewall or running `--reload`, allow the
actual SSH port in the permanent configuration with
`firewall-cmd --permanent --add-port=<porta>/tcp`. Use
`firewall-offline-cmd --add-port=<porta>/tcp` while `firewalld` is stopped. The reviewer did so
in the measurement above.

<a name="o-que-mudou-no-kit"></a>

## Installer change

The installer still offers the optional rule, with wording that states its scope. It applies to
host listeners and does not explain silent calls on Docker-published ports. The option
`DESKVOICE_APPLY_UFW` remains useful in an installation without Docker or when the daemon has
`"iptables": false`. In those cases, removing the rule could leave calls failing without an
explanation. The revised wording makes clear when the rule provides protection.

<a name="o-que-não-foi-medido"></a>

## Unverified items

- **Additional `firewalld` cases.** The test started `firewalld` after Docker. It did not measure
  both services starting together at boot. The reviewer tested the `DOCKER-USER` rule with
  `firewalld` active over TCP only. An actual call and automatic rule restoration at boot
  also remain unmeasured in that configuration.
- **External UDP.** check-host does not probe UDP. A local namespace with `veth` sent UDP
  through the same chain path (`PREROUTING` → DNAT → `FORWARD`) without traversing an external
  router. The TCP probes came from three countries. Section 6 covers the local UDP measurement,
  including the filtering rule. The `firewalld` UDP probes came from a different machine and network.
- **IPv6.** `ufw` also creates `(v6)` rules and Docker publishes on `[::]`. No external probe
  used IPv6. The `firewalld` test host had no public IPv6 address.
- **Docker with iptables disabled.** In this mode Docker does not write its rules and `ufw`
  applies again. This combination was unmeasured. The installer continues to offer the rule for it.
