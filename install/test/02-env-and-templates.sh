#!/usr/bin/env bash
# Generate the three environment files and render the Asterisk templates.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"

write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200
keys() { sed 's/=.*//' "$1" | sort | tr '\n' ' '; }
equal ".env fields (installer sets the version, images.env holds image addresses)" "PANEL_DOMAIN POSTGRES_PASSWORD RTP_END RTP_START UPDATE_AGENT_TOKEN WACALLS_ADMIN_PASSWORD WACALLS_ADMIN_USER WACALLS_API_TOKEN WAHA_API_KEY WAHA_API_KEY_SHA512 " "$(keys "$D/.env")"
equal "app.env fields" "ARI_PASSWORD ARI_USERNAME DATABASE_URL DESKVOICE_SECRET_KEY INTERNAL_TOKEN PUBLIC_IP PUBLIC_URL SYSTEM_DATABASE_URL " "$(keys "$D/app.env")"
equal "migrate.env fields" "APP_DB_PASSWORD MIGRATION_DATABASE_URL SYSTEM_DATABASE_URL SYSTEM_DB_PASSWORD " "$(keys "$D/migrate.env")"
for f in .env app.env migrate.env; do equal "mode 600 for $f" 600 "$(mode_of "$D/$f")"; done

owner_pw="$(env_get "$D/.env" POSTGRES_PASSWORD)"; app_pw="$(env_get "$D/migrate.env" APP_DB_PASSWORD)"; sys_pw="$(env_get "$D/migrate.env" SYSTEM_DB_PASSWORD)"
check "database owner password has the expected length" test "${#owner_pw}" -ge 32
lacks "app.env omits the database owner password" "$(cat "$D/app.env")" "$owner_pw"
lacks "app.env omits the migration URL" "$(cat "$D/app.env")" "MIGRATION_DATABASE_URL"
lacks ".env omits the encryption key" "$(cat "$D/.env")" "DESKVOICE_SECRET_KEY"
equal "DATABASE_URL uses the application role" "postgres://deskvoice_app:${app_pw}@postgres:5432/deskvoice" "$(env_get "$D/app.env" DATABASE_URL)"
equal "SYSTEM_DATABASE_URL uses the system role" "postgres://deskvoice_system:${sys_pw}@postgres:5432/deskvoice" "$(env_get "$D/app.env" SYSTEM_DATABASE_URL)"
equal "SYSTEM_DATABASE_URL igual nos dois arquivos" "$(env_get "$D/app.env" SYSTEM_DATABASE_URL)" "$(env_get "$D/migrate.env" SYSTEM_DATABASE_URL)"
equal "MIGRATION_DATABASE_URL uses the owner role" "postgres://deskvoice:${owner_pw}@postgres:5432/deskvoice" "$(env_get "$D/migrate.env" MIGRATION_DATABASE_URL)"
equal "encryption key encodes 32 bytes in Base64" 32 "$(env_get "$D/app.env" DESKVOICE_SECRET_KEY | base64 -d 2>/dev/null | wc -c | tr -d ' ')"
check "all three database passwords differ" test "$owner_pw" != "$app_pw" -a "$app_pw" != "$sys_pw"

# Run with different answers a second time. Configuration changes while secrets stay the same.
before="$(grep -hE '^(POSTGRES_PASSWORD|APP_DB_PASSWORD|SYSTEM_DB_PASSWORD|DESKVOICE_SECRET_KEY|INTERNAL_TOKEN|ARI_PASSWORD)=' "$D/.env" "$D/app.env" "$D/migrate.env")"
env_set "$D/.env" COMPOSE_PROFILES caddy
write_env_files "http://198.51.100.7" 198.51.100.7 ":80" 20000 20200
after="$(grep -hE '^(POSTGRES_PASSWORD|APP_DB_PASSWORD|SYSTEM_DB_PASSWORD|DESKVOICE_SECRET_KEY|INTERNAL_TOKEN|ARI_PASSWORD)=' "$D/.env" "$D/app.env" "$D/migrate.env")"
equal "rerun preserves each secret" "$before" "$after"
equal "rerun keeps all six secrets" 6 "$(printf '%s\n' "$after" | wc -l | tr -d ' ')"
equal "rerun updates the IP" 198.51.100.7 "$(env_get "$D/app.env" PUBLIC_IP)"
equal "rerun updates the port range" 20000 "$(env_get "$D/.env" RTP_START)"
lacks "remove legacy COMPOSE_PROFILES" "$(cat "$D/.env")" "COMPOSE_PROFILES"
equal "nenhuma chave duplicada" "" "$(cat "$D/.env" "$D/app.env" | sed 's/=.*//' | sort | uniq -d)"
for f in .env app.env migrate.env; do equal "preserve mode 600 for $f" 600 "$(mode_of "$D/$f")"; done

env_set "$D/x.env" K 'a\b&c|d$e "f"'
equal "env_set preserva caracteres especiais" 'a\b&c|d$e "f"' "$(env_get "$D/x.env" K)"

# Asterisk templates
render_asterisk_config
G="$D/asterisk/generated"
contains "ari.conf receives the ARI password" "$(cat "$G/ari.conf")" "password = $(env_get "$D/app.env" ARI_PASSWORD)"
equal "other users cannot enter the ARI password directory" 700 "$(mode_of "$G")"

# A hardened server uses umask 077, making the checkout and installer output readable by the owner
# only. Asterisk runs under a different user inside the container and must be able to read every
# mounted file. On the first real installation, neither the dial plan nor ARI loaded even though the
# health check passed.
( umask 077
  chmod 600 "$D/asterisk/extensions.conf" "$D/asterisk/http.conf" "$D/asterisk/modules.conf" "$D/asterisk/logger.conf"
  rm -rf "$G"
  source "$KIT/_common.sh"; render_asterisk_config )
for f in extensions.conf http.conf ari.conf rtp.conf pjsip.conf modules.conf logger.conf; do
  check "umask 077: $f exists in the mounted directory" test -s "$G/$f"
  equal "umask 077: Asterisk can read $f" 644 "$(mode_of "$G/$f")"
done
equal "umask 077: other VPS users still cannot enter the directory" 700 "$(mode_of "$G")"
contains "mount the dial plan from the repository" "$(cat "$G/extensions.conf")" "Stasis(deskvoice,inbound)"
# Use the installer’s Asterisk module list. Without it, res_pjsip_nat can exceed the pjproject
# module cap and force_rport and rewrite_contact have no effect on trunks.
check "mount modules.conf from the repository" cmp -s "$REPO/deploy/asterisk/modules.conf" "$G/modules.conf"
contains "o compose monta o modules.conf gerado" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/generated/modules.conf:/etc/asterisk/modules.conf:ro"
for m in res_pjsip_transport_websocket res_pjsip_messaging res_pjsip_history; do
  check "modules.conf excludes unused PJSIP module to leave room under the cap: $m" grep -qx "noload = $m.so" "$G/modules.conf"
done
# The test showed that presence and subscribed voicemail do not use slots. Removing them would
# change existing installations without addressing the cap. The five unlisted modules remain pending
# the architect’s decision.
for m in res_pjsip_pidf_body_generator res_pjsip_xpidf_body_generator res_pjsip_dialog_info_body_generator res_pjsip_mwi res_pjsip_mwi_body_generator res_pjsip_exten_state res_pjsip_publish_asterisk res_pjsip_phoneprov_provider res_pjsip_dlg_options res_pjsip_empty_info res_pjsip_maintenance res_pjsip_rfc3329 res_pjsip_sips_contact; do
  refuse "modules.conf leaves $m unchanged" grep -Eq "^[[:space:]]*noload[[:space:]]*=>?[[:space:]]*$m\.so" "$G/modules.conf"
done
for m in res_pjsip res_pjsip_pubsub chan_pjsip res_pjsip_session res_pjsip_sdp_rtp res_pjsip_nat res_pjsip_outbound_registration res_pjsip_authenticator_digest res_pjsip_outbound_authenticator_digest res_pjsip_endpoint_identifier_ip res_pjsip_endpoint_identifier_user res_pjsip_endpoint_identifier_anonymous res_pjsip_registrar res_pjsip_acl res_pjsip_caller_id res_pjsip_rfc3326 res_pjsip_dtmf_info res_pjsip_diversion res_pjsip_header_funcs res_pjsip_logger res_pjsip_refer; do
  refuse "o modules.conf nunca deixa fora $m" grep -Eq "^[[:space:]]*noload[[:space:]]*=>?[[:space:]]*$m\.so" "$G/modules.conf"
done
refuse "modules.conf does not exclude res_pjsip_nat, which Asterisk needs to start" grep -Eq '^[[:space:]]*require[^=]*=>?[[:space:]]*res_pjsip_nat' "$G/modules.conf"
check "modules.conf preserves the image autoload setting" grep -qx 'autoload=yes' "$G/modules.conf"
# Send Asterisk logs only to console so Docker can bound them. The file inside the container grew
# without limit and reached 20 GB on one installation.
check "mount logger.conf from the repository" cmp -s "$REPO/deploy/asterisk/logger.conf" "$G/logger.conf"
contains "o compose monta o logger.conf gerado" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/generated/logger.conf:/etc/asterisk/logger.conf:ro"
# Keep WARNING and ERROR on the console. NOTICE accounted for most log volume and reduced retention
# to about one day under the Compose cap. Reject a missing WARNING or a restored NOTICE.
equal "logger.conf sends only WARNING and ERROR to the console" "console => warning,error" "$(grep -Ev '^[[:space:]]*(;|\[|$)' "$G/logger.conf")"
equal "the logger module reloads a changed logger.conf without a restart" logger "$(asterisk_module_of logger.conf)"
lacks "Compose mounts no files directly from the repository" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/extensions.conf"
# Only a rollback can proceed without the modules.conf template because an older version may predate
# it. Installation and other runs without --rollback reject an incomplete repository.
mv "$D/asterisk/modules.conf" "$D/asterisk/modules.conf.fora"
out="$( ( source "$KIT/_common.sh"; render_asterisk_config ) 2>&1 )"; equal "installation fails without the modules.conf template" 1 "$?"
contains "identify the missing template" "$out" "Could not find template $D/asterisk/modules.conf"
check "preserve the existing generated modules.conf" test -s "$G/modules.conf"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "rollback proceeds without the modules.conf template" 0 "$?"
refuse "remove the generated modules.conf because the old Compose file no longer mounts it" test -e "$G/modules.conf"
mv "$D/asterisk/modules.conf.fora" "$D/asterisk/modules.conf"
# The previous release may also predate the logger.conf template.
mv "$D/asterisk/logger.conf" "$D/asterisk/logger.conf.fora"
( source "$KIT/_common.sh"; render_asterisk_config ) >/dev/null 2>&1; equal "installation fails without the logger.conf template" 1 "$?"
# The update put logger.conf on the reload list. Rollback removes that entry and keeps the others.
printf '%s\n' logger.conf rtp.conf > "$G/.reload-pending"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "rollback proceeds without the logger.conf template" 0 "$?"
refuse "remove the generated logger.conf because the old Compose file no longer mounts it" test -e "$G/logger.conf"
equal "remove only the missing file from the reload list" rtp.conf "$(cat "$G/.reload-pending")"
rm -f "$G/.reload-pending"
check "keep generating modules.conf because its template exists" test -s "$G/modules.conf"
mv "$D/asterisk/logger.conf.fora" "$D/asterisk/logger.conf"
mv "$D/asterisk/rtp.conf.tmpl" "$D/asterisk/rtp.conf.tmpl.fora"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "rollback requires the other templates" 1 "$?"
mv "$D/asterisk/rtp.conf.tmpl.fora" "$D/asterisk/rtp.conf.tmpl"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1
check "rollback generates modules.conf when the template exists" cmp -s "$REPO/deploy/asterisk/modules.conf" "$G/modules.conf"

# Single entry point: only Arcanex Voice Caddy publishes ports in either mode.
O="$D/docker-compose.override.yml"
services_with_ports() { awk '/^  [a-z-]+:/ { s = $1 } /^    ports:/ { print s }' "$1" | tr -d ':' | tr '\n' ' '; }
equal "base Compose publishes only Asterisk ports and lets the installer set Caddy ports" "asterisk " "$(services_with_ports "$REPO/deploy/docker-compose.yml")"
lacks "Caddy is required in the base Compose file" "$(awk '/^  caddy:/ { on = 1; next } on && /^  [a-z-]+:/ { on = 0 } on' "$REPO/deploy/docker-compose.yml")" "profiles:"
equal "base Compose uses profiles only for optional services (both WhatsApp services and Laya)" "waha wacalls laya " "$(awk '/^  [a-z-]+:/ { s = $1 } /^    profiles:/ { print s }' "$REPO/deploy/docker-compose.yml" | tr -d ':' | tr '\n' ' ')"
contains "Caddy routes browser voice" "$(cat "$REPO/deploy/Caddyfile")" "reverse_proxy voice:8091"
contains "Caddy routes other requests to the panel" "$(cat "$REPO/deploy/Caddyfile")" "reverse_proxy panel:3000"
hops() { env_get "$D/app.env" TRUSTED_PROXY_HOPS; }
ports_published() { sed -n 's/^ *- "\(.*\)"$/\1/p' "$O" | tr '\n' ' '; }
setting() { sed -n "s/.*$1: \"\(.*\)\".*/\1/p" "$O"; }

apply_entry caddy voz.exemplo.com.br
equal "free ports 80/443 with a domain: publish 80 and 443" "80:80 443:443 " "$(ports_published)"
equal "free ports 80/443 with a domain: Caddy serves the domain with automatic HTTPS" voz.exemplo.com.br "$(setting CADDY_SITE)"
equal "free ports 80/443 with a domain: Caddy trusts no external proxies" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "free ports 80/443 with a domain: the panel expects one proxy hop" 1 "$(hops)"
equal "only Caddy publishes a port" "caddy " "$(services_with_ports "$O")"
lacks "the panel never publishes a port" "$(cat "$O")" "3000"
lacks "the voice worker never publishes a port" "$(cat "$O")" "8091"
equal "publishing settings file is readable only by the owner" 600 "$(mode_of "$O")"

apply_entry caddy ""
equal "free ports 80/443 without a domain: HTTP only on port 80" "80:80 " "$(ports_published)"
equal "free ports 80/443 without a domain: Caddy site is :80" ":80" "$(setting CADDY_SITE)"
equal "free ports 80/443 without a domain: one proxy hop" 1 "$(hops)"

apply_entry external voz.exemplo.com.br 127.0.0.1 3080
equal "operator proxy: publish a single loopback port" "127.0.0.1:3080:80 " "$(ports_published)"
equal "operator proxy: Caddy uses HTTP because the proxy terminates HTTPS" ":80" "$(setting CADDY_SITE)"
equal "operator proxy: Caddy listens only for its private network neighbor" private_ranges "$(setting CADDY_TRUSTED_PROXIES)"
equal "operator proxy: the panel expects two proxy hops" 2 "$(hops)"
equal "operator proxy: only Caddy publishes a port" "caddy " "$(services_with_ports "$O")"

apply_entry external "" 0.0.0.0 3080
equal "public IP without a domain: publish one port" "0.0.0.0:3080:80 " "$(ports_published)"
equal "public IP without a domain: Caddy receives direct clients and discards incoming forwarding headers" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "public IP without a domain: one proxy hop" 1 "$(hops)"
apply_entry external "" 127.0.0.1 3080
equal "tunnel without a domain: publish a single loopback port" "127.0.0.1:3080:80 " "$(ports_published)"
equal "tunnel without a domain: discard incoming forwarding headers" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "tunnel without a domain: one proxy hop" 1 "$(hops)"
equal "write TRUSTED_PROXY_HOPS exactly once" 1 "$(grep -c '^TRUSTED_PROXY_HOPS=' "$D/app.env")"

# Legacy two-port panel and voice installations converge without prompting.
legacy_two_ports() {  # legacy_two_ports <panel address>
  printf '# Gerado pelo instalador: 80/443 já são de outro proxy nesta máquina.\nservices:\n  panel:\n    ports:\n      - "%s:3080:3000"\n  voice:\n    ports:\n      - "127.0.0.1:3081:8091"\n' "$1" > "$O"
  env_set "$D/app.env" VOICE_WEB_PUBLIC_PORT 3081; env_set "$D/app.env" TRUSTED_PROXY_HOPS 0; env_set "$D/.env" COMPOSE_PROFILES ""
}
legacy_two_ports 127.0.0.1; env_set "$D/.env" PANEL_DOMAIN localhost
equal "legacy format: read the panel address and port" "127.0.0.1 3080" "$(published_entry)"
converge_entry
equal "legacy tunnel: Caddy takes over the existing panel port" "127.0.0.1:3080:80 " "$(ports_published)"
lacks "legacy installation removes voice port 3081" "$(cat "$O")" "3081"
equal "legacy settings: only Caddy publishes a port" "caddy " "$(services_with_ports "$O")"
lacks "legacy settings remove VOICE_WEB_PUBLIC_PORT from app.env" "$(cat "$D/app.env")" "VOICE_WEB_PUBLIC_PORT"
lacks "legacy settings remove COMPOSE_PROFILES from .env" "$(cat "$D/.env")" "COMPOSE_PROFILES"
equal "legacy tunnel: one proxy hop" 1 "$(hops)"
before_again="$(cat "$O" "$D/app.env" "$D/.env")"; converge_entry
equal "rerunning convergence leaves the configuration unchanged" "$before_again" "$(cat "$O" "$D/app.env" "$D/.env")"
legacy_two_ports 0.0.0.0; converge_entry
equal "legacy public IP: keep the original port publicly accessible" "0.0.0.0:3080:80 " "$(ports_published)"
legacy_two_ports 127.0.0.1; env_set "$D/.env" PANEL_DOMAIN voz.exemplo.com.br; converge_entry
equal "legacy domain with an operator proxy: keep the original port" "127.0.0.1:3080:80 " "$(ports_published)"
equal "legacy domain with an operator proxy: two proxy hops" 2 "$(hops)"
rm "$O"; env_set "$D/.env" COMPOSE_PROFILES caddy; converge_entry
equal "legacy Caddy on 80/443 without a settings file: publish 80 and 443" "80:80 443:443 " "$(ports_published)"
equal "legacy Caddy on 80/443: serve the domain" voz.exemplo.com.br "$(setting CADDY_SITE)"
rm "$O"; env_set "$D/.env" PANEL_DOMAIN ":80"; converge_entry
equal "legacy Caddy without a domain: publish port 80 only" "80:80 " "$(ports_published)"
equal "current format: published_entry reads the Caddy port" "127.0.0.1 3080" "$(apply_entry external "" 127.0.0.1 3080; published_entry)"
contains "rtp.conf receives the start of the RTP range" "$(cat "$G/rtp.conf")" "rtpstart=20000"
contains "rtp.conf receives the end of the range" "$(cat "$G/rtp.conf")" "rtpend=20200"
contains "pjsip.conf advertises the public address for media" "$(cat "$G/pjsip.conf")" "external_media_address=198.51.100.7"
contains "pjsip.conf advertises the public address for signaling" "$(cat "$G/pjsip.conf")" "external_signaling_address=198.51.100.7"
contains "pjsip.conf accepts a missing trunks file" "$(cat "$G/pjsip.conf")" "#tryinclude generated/pjsip_trunks.conf"
lacks "leave no installer \${...} placeholder" "$(cat "$G"/*.conf | grep -E '\$\{(ARI_PASSWORD|PUBLIC_IP|RTP_START|RTP_END)\}')" '${'

printf 'x=${EXTEN} y=${PUBLIC_IP} z=${PUBLIC_IP}\n' > "$SANDBOX/t.tmpl"
PUBLIC_IP='1.2.3.4' render_template "$SANDBOX/t.tmpl" "$SANDBOX/t.out"
equal "replace all template occurrences and keep the Asterisk variable intact" 'x=${EXTEN} y=1.2.3.4 z=1.2.3.4' "$(cat "$SANDBOX/t.out")"
refuse "reject a template with an empty variable" bash -c "source '$KIT/_common.sh'; PUBLIC_IP='' render_template '$SANDBOX/t.tmpl' '$SANDBOX/t2.out'"
refuse "an empty variable leaves no partial output file" test -e "$SANDBOX/t2.out"
finish
