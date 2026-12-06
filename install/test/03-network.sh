#!/usr/bin/env bash
# Network decisions: NAT, busy ports, and the panel’s entry point.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR

equal "public IP matches interface IP: direct" direct "$(nat_status 203.0.113.10 203.0.113.10)"
equal "public IP differs from interface IP: NAT" nat "$(nat_status 203.0.113.10 10.0.0.5)"
equal "missing interface IP: unknown" unknown "$(nat_status 203.0.113.10 "")"
equal "missing public IP: unknown" unknown "$(nat_status "" 10.0.0.5)"
echo 10.0.0.5 > "$FAKE_DIR/iface_ip"
equal "read the interface IP from the route" 10.0.0.5 "$(interface_ip)"
equal "discover the public IP" 203.0.113.10 "$(discover_public_ip)"
echo "<html>erro</html>" > "$FAKE_DIR/public_ip"
equal "discard a response that is not an IP" "" "$(discover_public_ip)"

ss_udp='UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*
UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*
UNCONN 0 0 [::]:10050 [::]:*
UNCONN 0 0 0.0.0.0:10050 0.0.0.0:* users:(("docker-proxy",pid=1,fd=4))'
equal "read ports from ss without duplicates" "53 5060 10050 " "$(printf '%s\n' "$ss_udp" | ports_from_ss | tr '\n' ' ')"
equal "find a busy port within the audio range" "10050 " "$(printf '%s\n' "$ss_udp" | ports_from_ss | busy_in_range 10000 10200 | tr '\n' ' ')"
equal "report no conflicts for a free port range" "" "$(printf '%s\n' "$ss_udp" | ports_from_ss | busy_in_range 20000 20200)"
equal "empty ss output: no busy ports" "" "$(printf '' | ports_from_ss)"

equal "80 e 443 livres: nosso Caddy" caddy "$(decide_proxy_mode 0 0 0)"
equal "another proxy owns port 80: external proxy mode" external "$(decide_proxy_mode 1 0 0)"
equal "another proxy owns port 443: external proxy mode" external "$(decide_proxy_mode 0 1 0)"
equal "another proxy owns both ports: external proxy mode" external "$(decide_proxy_mode 1 1 0)"
equal "ports held by our Caddy: keep it on reinstall" caddy "$(decide_proxy_mode 1 1 1)"
# On reinstall, count our running Caddy as the owner of 80/443 only if it publishes those ports.
D="$DESKVOICE_DEPLOY_DIR"; mkdir -p "$D"
equal "stopped Caddy does not own ports 80/443" 0 "$(own_caddy_on_80 0)"
equal "running Caddy on a legacy installation without settings owns ports 80/443" 1 "$(own_caddy_on_80 1)"
write_proxy_override voz.exemplo.com.br 127.0.0.1/32 80:80 443:443
equal "running Caddy published on port 80 owns the port" 1 "$(own_caddy_on_80 1)"
write_proxy_override :80 private_ranges 127.0.0.1:3080:80
equal "running Caddy on a local port means another proxy owns ports 80/443" 0 "$(own_caddy_on_80 1)"
equal "reinstall keeps external proxy mode" external "$(decide_proxy_mode 1 1 "$(own_caddy_on_80 1)")"
rm "$D/docker-compose.override.yml"
equal "trust settings for Caddy on 80/443 with a domain" "1 127.0.0.1/32" "$(trust_for_mode caddy 1)"
equal "trust settings for Caddy on 80/443 without a domain" "1 127.0.0.1/32" "$(trust_for_mode caddy 0)"
equal "trust settings for a domain behind the operator proxy" "2 private_ranges" "$(trust_for_mode external 1)"
equal "trust settings for a local port without a domain, public or tunneled" "1 127.0.0.1/32" "$(trust_for_mode external 0)"
equal "free local port uses the first candidate" 3080 "$(printf '80\n443\n' | pick_free_port 3080)"
equal "skip a busy local port and choose the next free port" 3082 "$(printf '80\n3080\n3081\n' | pick_free_port 3080)"

finish
