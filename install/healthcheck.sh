#!/usr/bin/env bash
# Check Arcanex Voice health. Each service has a status and detail.
#
#   bash install/healthcheck.sh             print a readable report
#   bash install/healthcheck.sh --json      print JSON for automation
#   bash install/healthcheck.sh --essential check only core services
#
# The report uses ok, warn, and fail. JSON preserves ok, aviso, and falha for compatibility.
# Exit codes: 0 means no failure. 1 means an essential service failed (database, dashboard,
# dashboard database access, sign-in, Asterisk, SIP modules, voice worker, telephony control,
# or routines). 2 means another service failed (queue, phone line, voice engine, web entry
# point, WhatsApp, WhatsApp calls, firewall, ports, or disk). The update agent and
# Asterisk log checks can warn without changing the exit status.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

as_json=0; only_essential=0
for arg in "$@"; do
  case "$arg" in
    --json) as_json=1 ;;
    --essential) only_essential=1 ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $arg." "Use --json, --essential, or no options." ;;
  esac
done
require_install

# Os módulos PJSIP sem os quais uma ligação não passa, ou uma linha não registra, ou o NAT não vale.
# A linha "SIP modules" reprova se um deles falta ou está parado.
SIP_ESSENTIAL_MODULES="res_pjsip chan_pjsip res_pjsip_session res_pjsip_sdp_rtp res_pjsip_nat res_pjsip_outbound_registration res_pjsip_authenticator_digest res_pjsip_outbound_authenticator_digest res_pjsip_endpoint_identifier_ip res_pjsip_endpoint_identifier_user res_pjsip_endpoint_identifier_anonymous res_pjsip_registrar res_pjsip_refer res_pjsip_pubsub"

# A partir deste tamanho a pasta de log do Asterisk vira aviso (ver a linha "Asterisk log").
ASTERISK_LOG_WARN_MB=1024

RESULTS=""   # linhas `id|nome|essencial|estado|detalhe`
add() { RESULTS="$RESULTS$1|$2|$3|$4|$(printf '%s' "$5" | tr '\n|' '  ')"$'\n'; }

running() { [ -n "$(dc ps -q --status running "$1" 2>/dev/null)" ]; }
# Pergunta de DENTRO do contêiner: a rota não é publicada sem passar pelo proxy.
# Com prazo: painel que aceita a conexão e não responde não pode travar a checagem.
# Linha que falta numa resposta 200 é aviso, não falha: é um painel de versão anterior à linha
# (a checagem de uma versão rodando contra o painel de outra, numa volta sem git), e não defeito.
probe_js() {
  cat <<JS
fetch('$1',{signal:AbortSignal.timeout(8000)}).then(async r=>{const j=await r.json().catch(()=>null);const d=(j&&j.data)||{};
for(const k of [$2]){const p=d[k]||{};const old=r.ok&&j&&!p.status;console.log(k+'|'+(p.status||(old?'warn':'fail'))+'|'+String(p.detail||(old?'this dashboard version does not report this check':'no response for '+k+' (HTTP '+r.status+')')).replace(/[\\n|]/g,' '))}
}).catch(e=>{console.log('unreachable|fail|'+String(e.message).replace(/[\\n|]/g,' '))})
JS
}
# Pede ao Caddy, de dentro da rede, o painel e o /voice-ws. Devolve `panel|<HTTP>` e
# `voice|<HTTP>`; em erro de conexão, `erro <motivo>` no lugar do número. O serviço de voz
# responde 426 a quem chega sem WebSocket: é a prova de que o caminho vai até ele.
# Devolve também `agent|<HTTP>|<bytes do corpo>` para a rota do agente de atualização: quem a
# recusa tem de ser o Caddy (404 de corpo vazio). Se o 404 vem com corpo, quem respondeu foi o
# painel: o Caddy está rodando um Caddyfile antigo, sem a regra.
#   entry_probe_js <http|https> <porta> <nome do site>
entry_probe_js() {
  cat <<JS
const m=require('$1');
const hit=(p,size)=>new Promise(done=>{const q=m.request({host:'caddy',port:$2,path:p,servername:'$3',headers:{Host:'$3'},rejectUnauthorized:false,timeout:8000},r=>{let n=0;r.on('data',d=>n+=d.length).on('end',()=>done(r.statusCode+(size?'|'+n:'')))});
q.on('timeout',()=>q.destroy(new Error('no response after 8s')));q.on('error',e=>done('erro '+String(e.code||e.message).replace(/[\\n|]/g,' ')));q.end()});
(async()=>{console.log('panel|'+await hit('/api/v1/system/health'));console.log('voice|'+await hit('/voice-ws'));console.log('agent|'+await hit('/api/v1/system/agent',1))})();
JS
}
label() { case "$1" in ok) echo ok ;; warn) echo aviso ;; *) echo falha ;; esac; }

# ── Banco ──
if ! running postgres; then
  add database "Database" 1 falha "The Postgres container is stopped. Check docker compose -f deploy/docker-compose.yml logs --tail 50 postgres"
elif dc exec -T postgres pg_isready -q -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
  add database "Database" 1 ok "Postgres accepts connections"
else
  add database "Database" 1 falha "Postgres is running but does not accept connections. It may be starting or out of disk space."
fi

# ── Asterisk ──
if ! running asterisk; then
  add asterisk "Asterisk" 1 falha "The Asterisk container is stopped. Check docker compose -f deploy/docker-compose.yml logs --tail 50 asterisk"
elif uptime="$(dc exec -T asterisk asterisk -rx 'core show uptime' 2>/dev/null | head -n 1)" && [ -n "$uptime" ]; then
  add asterisk "Asterisk" 1 ok "$uptime"
  # ── Módulos SIP: o teto de módulos do pjproject estoura na partida ("Too many modules
  #    registered") e o último módulo PJSIP a registrar fica parado, sem que o Asterisk deixe de
  #    responder. Qual perde a vaga depende da ordem de leitura do diretório de módulos, que muda de
  #    máquina para máquina: na imagem fixada, numa máquina era o res_pjsip_nat (force_rport e
  #    rewrite_contact das linhas sem efeito), noutra pode ser outro. Por isso a linha reprova em
  #    qualquer ordem: um essencial ausente ou parado, QUALQUER módulo PJSIP "Not Running", ou o
  #    estouro no log da partida atual (desde o State.StartedAt: uma partida antiga não conta).
  #    Essencial: o install.sh e a volta da atualização esperam por ela. ──
  sip_list="$(dc exec -T asterisk asterisk -rx 'module show like pjsip' 2>/dev/null || true)"
  # `rodando <módulo>` ou `parado <módulo>`, sem o .so. "Not Running" contém "Running": vem antes.
  sip_state="$(printf '%s\n' "$sip_list" | awk '$1 ~ /\.so$/ { m = $1; sub(/\.so$/, "", m); if (/ Not Running/) print "parado " m; else if (/ Running/) print "rodando " m; else print "outro " m }')"
  sip_running=0; sip_stopped=""; sip_missing=""
  while read -r st m; do
    [ -n "$m" ] || continue
    case "$st" in rodando) sip_running=$((sip_running + 1)) ;; parado) sip_stopped="$sip_stopped $m" ;; esac
  done <<<"$sip_state"
  for m in $SIP_ESSENTIAL_MODULES; do
    case $'\n'"$sip_state"$'\n' in
      *$'\n'"rodando $m"$'\n'*) ;;
      *) case " $sip_stopped " in *" $m "*) ;; *) sip_missing="$sip_missing $m" ;; esac ;;
    esac
  done
  sip_cid="$(dc ps -q asterisk 2>/dev/null | head -n 1 || true)"
  sip_started="$(docker inspect -f '{{.State.StartedAt}}' "$sip_cid" 2>/dev/null || true)"
  sip_overflow=0
  if [ -n "$sip_started" ]; then
    sip_overflow="$(docker logs --since "$sip_started" "$sip_cid" 2>&1 | grep -c 'Too many modules registered' || true)"
  fi
  if [ -z "$sip_stopped$sip_missing" ] && [ "${sip_overflow:-0}" -eq 0 ]; then
    if [ -n "$sip_started" ]; then
      add sip_modules "SIP modules" 1 ok "Running PJSIP modules: $sip_running. No \"Too many modules\" errors since startup."
    else
      add sip_modules "SIP modules" 1 ok "Running PJSIP modules: $sip_running. Could not read the startup log."
    fi
  else
    sip_detail=""
    if [ -n "$sip_stopped" ]; then sip_detail="Stopped PJSIP modules:${sip_stopped// /, }"; fi
    if [ -n "$sip_missing" ]; then sip_detail="${sip_detail:+$sip_detail; }Missing essential PJSIP modules:${sip_missing// /, }"; fi
    sip_detail="${sip_detail//:, /: }"
    if [ "${sip_overflow:-0}" -gt 0 ]; then sip_detail="${sip_detail:+$sip_detail; }The current startup log reports \"Too many modules registered\". A PJSIP module could not load."; fi
    case " $sip_stopped $sip_missing " in
      *" res_pjsip_nat "*) sip_detail="$sip_detail. force_rport and rewrite_contact have no effect, so calls behind NAT can connect without audio." ;;
    esac
    add sip_modules "SIP modules" 1 falha "$sip_detail. Run bash install/install.sh. If the problem persists, look for \"Too many modules\" in docker compose -f deploy/docker-compose.yml logs asterisk"
  fi
else
  add asterisk "Asterisk" 1 falha "Asterisk is running but does not respond to commands"
fi

# ── Painel (e, por ele, as ligações painel → banco e rotinas → fila, a linha telefônica e o motor
#    de voz). A rota responde essas linhas sem sessão. ──
panel_lines=""
if running panel; then
  panel_lines="$(dc exec -T panel node -e "$(probe_js http://127.0.0.1:3000/api/v1/system/health "'panel','database','routines','trunk','engine'")" 2>/dev/null || true)"
fi
piece() { printf '%s\n' "$panel_lines" | awk -F'|' -v k="$1" -v f="$2" '$1 == k { print $f; exit }'; }
# Uma linha que quem sabe é o painel. Sem resposta dele, aviso: a linha "Dashboard" já acusa a falha.
#   from_panel <id> <nome> <essencial: 0|1> <chave na rota de saúde>
from_panel() {
  if [ -n "$(piece "$4" 1)" ]; then add "$1" "$2" "$3" "$(label "$(piece "$4" 2)")" "$(piece "$4" 3)"
  else add "$1" "$2" "$3" aviso "The dashboard did not respond. Restore dashboard access first."; fi
}
if ! running panel; then
  add panel "Dashboard" 1 falha "The dashboard container is stopped. Check docker compose -f deploy/docker-compose.yml logs --tail 50 panel"
elif [ -z "$panel_lines" ] || [ -n "$(piece unreachable 1)" ]; then
  add panel "Dashboard" 1 falha "The dashboard is running but did not respond (${panel_lines:-no output}). Wait 30 seconds in case it is starting, then try again."
else
  add panel "Dashboard" 1 "$(label "$(piece panel 2)")" "$(piece panel 3)"
fi
# O Postgres aceitar conexão (linha "Database") não prova que o painel entra nele: a senha do papel da
# aplicação, que as migrations redefinem, ou a rede podem estar erradas. Sem isso não há nem login.
from_panel panel_database "Dashboard to database" 1 database

# ── Login do painel ──
# A rota de saúde responde "painel ok, banco ok" mesmo quando ninguém consegue entrar: ela lê o
# banco por outro caminho, e uma volta de versão que trocou a coluna que o login lê passou pela
# instalação "com todas as peças essenciais respondendo" (issue #392). Esta sonda faz o pedido de
# login de verdade, de dentro do contêiner, com uma credencial que não existe: o certo é 401, e um
# 5xx é o defeito. Não cria usuário nem guarda senha, e o e-mail é novo a cada execução para não
# gastar o limite de tentativas do login (5 por par e-mail+endereço, 50 por e-mail). Uma tentativa
# só: a checagem não repete.
login_js() {
  cat <<JS
const t=require('crypto').randomUUID();
const b=JSON.stringify({email:'saude-'+t+'@invalid',password:t});
fetch('http://127.0.0.1:3000/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:b,signal:AbortSignal.timeout(8000)})
 .then(r=>console.log('login|'+r.status))
 .catch(e=>console.log('login|0|'+String(e.message)));
JS
}
if ! running panel || [ -z "$panel_lines" ] || [ -n "$(piece unreachable 1)" ]; then
  add login "Dashboard sign-in" 1 aviso "The dashboard did not respond. Restore dashboard access first."
else
  login_line="$(dc exec -T panel node -e "$(login_js)" </dev/null 2>/dev/null || true)"
  login_code="$(printf '%s\n' "$login_line" | awk -F'|' '$1 == "login" { print $2; exit }')"
  login_why="$(printf '%s\n' "$login_line" | awk -F'|' '$1 == "login" { print $3; exit }')"
  case "$login_code" in
    401) add login "Dashboard sign-in" 1 ok "The sign-in endpoint responded and rejected nonexistent credentials (HTTP $login_code)" ;;
    # 400 sai da leitura do corpo, antes de qualquer consulta ao banco: não prova o login. Aviso, e
    # não falha, para uma sonda desatualizada não fazer o update.sh voltar uma atualização boa.
    400) add login "Dashboard sign-in" 1 aviso "The sign-in endpoint rejected the probe request (HTTP 400) before querying the database. Update the install kit and try again." ;;
    # Limite de tentativas: não é erro de servidor, e também não prova que o login chega ao banco.
    429) add login "Dashboard sign-in" 1 aviso "Sign-in is rate-limited (HTTP 429), so database access could not be verified. Run this check again in a few minutes." ;;
    2[0-9][0-9]) add login "Dashboard sign-in" 1 falha "The sign-in endpoint accepted nonexistent credentials (HTTP $login_code), which indicates unauthorized access. Run bash install/diagnose.sh" ;;
    5[0-9][0-9]) add login "Dashboard sign-in" 1 falha "The sign-in endpoint returned a server error (HTTP $login_code), even though the dashboard and database respond. Check docker compose -f deploy/docker-compose.yml logs --tail 50 panel" ;;
    0) add login "Dashboard sign-in" 1 falha "The sign-in endpoint did not respond (${login_why:-no response})" ;;
    "") add login "Dashboard sign-in" 1 falha "The sign-in probe did not respond (${login_line:-no output})" ;;
    *) add login "Dashboard sign-in" 1 falha "The sign-in endpoint returned HTTP $login_code instead of rejecting the nonexistent credentials. Run bash install/diagnose.sh" ;;
  esac
fi

# ── Worker de voz e rotinas ──
if ! running voice; then
  add voice "Voice worker" 1 falha "The voice container is stopped, so calls are unanswered. Check docker compose -f deploy/docker-compose.yml logs --tail 50 voice"
elif voice_line="$(dc exec -T voice node -e "fetch('http://127.0.0.1:8090/health',{signal:AbortSignal.timeout(8000)}).then(async r=>{if(!r.ok)process.exit(1);const j=await r.json().catch(()=>({}));const a=j.asterisk||{};console.log('asterisk|'+(a.status||'fail')+'|'+String(a.detail||'no detail').replace(/[\\n|]/g,' '))}).catch(()=>process.exit(1))" 2>/dev/null)"; then
  add voice "Voice worker" 1 ok "Responding"
  # O Asterisk responder a comandos não basta: é por esta conexão que a ligação chega ao agente.
  # Sem ela o Asterisk fica de pé e nenhuma chamada é atendida.
  ari_status="$(printf '%s\n' "$voice_line" | awk -F'|' '$1 == "asterisk" { print $2; exit }')"
  ari_detail="$(printf '%s\n' "$voice_line" | awk -F'|' '$1 == "asterisk" { print $3; exit }')"
  if [ "$ari_status" = ok ]; then
    add telephony "Telephony control" 1 ok "The voice process is connected to Asterisk${ari_detail:+ ($ari_detail)}"
  else
    add telephony "Telephony control" 1 falha "The voice process cannot reach Asterisk (${ari_detail:-no response}). Asterisk may have missed its configuration. Run bash install/install.sh. If it persists, check docker compose -f deploy/docker-compose.yml logs --tail 50 asterisk"
  fi
else
  add voice "Voice worker" 1 falha "The voice worker is running but does not respond. Check its connection to Asterisk."
fi
if running routines; then add routines "Routines" 1 ok "Process running"
else add routines "Routines" 1 falha "The routines container is stopped. Post-call summaries and notifications will wait."; fi

if [ "$only_essential" = 0 ]; then
  # ── Rotinas → fila: o processo de rotinas escuta a fila no banco, e a fila anda. Não é essencial
  #    (e por isso não provoca a volta da atualização): sem ele as ligações seguem sendo atendidas,
  #    e o que ele faria (resumos, avisos) espera na fila, gravada no banco, até ele voltar. A volta
  #    restauraria o banco do backup, perdendo o que entrou durante a tentativa, para um defeito que
  #    pode ser anterior à atualização: a fila atrasada mede o que esperou, de antes dela também.
  #    O processo de rotinas parado continua sendo falha essencial, na linha "Routines". ──
  from_panel routines_queue "Routines queue" 0 routines
  # ── Linha telefônica e motor de voz: quem sabe é o painel ──
  from_panel trunk "Phone line" 0 trunk
  from_panel engine "Voice engine" 0 engine

  # ── Entrada única: painel e voz do navegador pelo mesmo endereço ──
  # Pergunta de dentro da rede, ao Caddy, pelos dois caminhos. É a ligação que faltava:
  # "o painel abre e a voz não conecta" tem que aparecer aqui, não na tela de quem ligou.
  entry_at="$(entry_target)"; entry_lines=""
  entry_ports="$(sed -n 's/^ *- "\(.*\)"$/\1/p' "$PROXY_OVERRIDE" 2>/dev/null | tr '\n' ' ' || true)"
  if [ -f "$PROXY_OVERRIDE" ] && grep -q ':3000"' "$PROXY_OVERRIDE"; then
    add entry "Web entry point" 0 falha "This installation still publishes the dashboard and browser audio on separate ports, which breaks \"Talk to the agent\". Run bash install/install.sh to switch to a shared port and keep the dashboard port."
  elif [ -z "$entry_at" ] || [ -z "$entry_ports" ]; then
    add entry "Web entry point" 0 falha "Arcanex Voice Caddy has no published port, so the dashboard is unreachable externally. Run bash install/install.sh"
  elif ! running caddy; then
    add entry "Web entry point" 0 falha "Arcanex Voice Caddy is stopped, so the dashboard is unreachable externally. Check docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"
  elif ! running panel; then
    add entry "Web entry point" 0 aviso "The dashboard is stopped. Start it before checking the web entry point."
  else
    entry_scheme="${entry_at%% *}"; entry_site="${entry_at##* }"
    # shellcheck disable=SC2086  # entry_target devolve três palavras, de propósito
    entry_lines="$(dc exec -T panel node -e "$(entry_probe_js $entry_at)" 2>/dev/null || true)"
    entry_panel="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "panel" { print $2; exit }')"
    entry_voice="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "voice" { print $2; exit }')"
    case "$entry_panel" in
      200)
        case "$entry_voice" in
          426|400) add entry "Web entry point" 0 ok "The dashboard and browser audio respond on the same address (published on ${entry_ports% })" ;;
          502|503|504) add entry "Web entry point" 0 falha "The dashboard responds, but /voice-ws cannot reach the voice service (HTTP $entry_voice). \"Talk to the agent\" cannot connect. Check docker compose -f deploy/docker-compose.yml logs --tail 50 voice" ;;
          [1-5][0-9][0-9]) add entry "Web entry point" 0 falha "The dashboard responds, but /voice-ws returned HTTP $entry_voice instead of requesting a WebSocket connection. \"Talk to the agent\" cannot connect. Run bash install/install.sh" ;;
          *) add entry "Web entry point" 0 falha "The dashboard responds, but /voice-ws did not respond (${entry_voice:-no output}). \"Talk to the agent\" cannot connect." ;;
        esac ;;
      [1-4][0-9][0-9]) add entry "Web entry point" 0 falha "Arcanex Voice Caddy answered HTTP $entry_panel instead of forwarding the request to the dashboard. The Caddy site address does not match the address in use. Run bash install/install.sh" ;;
      5[0-9][0-9]) add entry "Web entry point" 0 falha "Arcanex Voice Caddy cannot reach the dashboard (HTTP $entry_panel). Check docker compose -f deploy/docker-compose.yml logs --tail 50 caddy" ;;
      *)
        if [ "$entry_scheme" = https ]; then add entry "Web entry point" 0 falha "Caddy did not respond over HTTPS for $entry_site (${entry_panel:-no output}). The domain may still need to point to this VPS before Caddy can issue a certificate. Check docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"
        else add entry "Web entry point" 0 falha "Arcanex Voice Caddy did not respond (${entry_panel:-no output}). Check docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"; fi ;;
    esac
  fi

  # ── Rede do proxy: a ligação declarada sobrevive ao recreate; a manual, não ──
  # Instalação anterior à 0.11.0 ligava o Caddy à rede do outro sistema com `docker network connect`.
  # Essa ligação não fica em arquivo nenhum: o contêiner recriado (atualização, volta, restauração ou
  # reinício da máquina) nasce fora da rede, e o domínio do painel passa a responder 502 sem que nada
  # aqui dentro pareça errado. Aviso, não falha: o produto funciona; o que se perde é a publicação.
  # Só a rede existir não prova a ligação à mão: o guia também documenta o proxy do CRM entrando na
  # deskvoice_internal, e ali a _caddy-sites existe sem precisar ser gravada. Por isso o aviso diz o
  # que viu e traz a consequência como condição.
  proxy_declared="$(proxy_network)"
  proxy_missing="$(missing_proxy_network)"
  proxy_found="$(redes_de_proxy | tr '\n' ' ' | sed 's/ *$//')"
  if [ -n "$proxy_missing" ]; then
    add proxy "Proxy network" 0 aviso "The saved network $proxy_missing is missing. Arcanex Voice cannot start again until the other system recreates it or you remove the mapping with DESKVOICE_PROXY_NETWORK=off bash install/install.sh"
  elif [ -n "$proxy_declared" ]; then
    add proxy "Proxy network" 0 ok "Caddy joins $proxy_declared as deskvoice. The connection survives updates, rollbacks, and restarts."
  elif [ -z "$proxy_found" ]; then
    add proxy "Proxy network" 0 ok "This installation does not use another system's proxy network"
  elif [ "$(printf '%s\n' "$proxy_found" | wc -w)" -eq 1 ]; then
    add proxy "Proxy network" 0 aviso "Network $proxy_found exists but is not saved. If the dashboard uses that proxy, the manual connection is lost when Caddy is replaced and the domain returns HTTP 502. Save it with DESKVOICE_PROXY_NETWORK=$proxy_found bash install/install.sh"
  else
    add proxy "Proxy network" 0 aviso "Proxy networks exist ($proxy_found) but none are saved. If one hosts the dashboard proxy, save it with DESKVOICE_PROXY_NETWORK=<network> bash install/install.sh"
  fi

  # ── WhatsApp por QR Code: o serviço, que só existe na instalação que o pediu pela tela ──
  # "Não instalado" é o estado normal, nunca falha. Instalado, é perguntado a partir do painel,
  # que é quem fala com ele; qualquer resposta HTTP abaixo de 500 conta. Se há um número conectado,
  # só a tela diz.
  if ! whatsapp_enabled; then
    add whatsapp "WhatsApp" 0 ok "Not installed. To connect a number, install the service in Settings → WhatsApp."
  elif ! running waha; then
    add whatsapp "WhatsApp" 0 falha "The WhatsApp service (WAHA) is installed but stopped. WhatsApp messages and notifications cannot be sent. Check docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha"
  elif [ -z "$(env_get "$ENV_FILE" WAHA_API_KEY)" ]; then
    add whatsapp "WhatsApp" 0 falha "WhatsApp is running, but its API key is missing, so the dashboard cannot connect a number. Run bash install/update.sh"
  elif ! running panel; then
    add whatsapp "WhatsApp" 0 aviso "The dashboard is stopped. Start it before checking WhatsApp."
  elif dc exec -T panel node -e "fetch('http://waha:3000/ping',{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    add whatsapp "WhatsApp" 0 ok "Installed and responding. Check Settings → WhatsApp for connected numbers."
  else
    add whatsapp "WhatsApp" 0 falha "The WhatsApp service (WAHA) is running but does not respond to the dashboard. Check docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha"
  fi

  # ── Ligação pelo WhatsApp (WaCalls): o mesmo molde ──
  # Perguntado a partir do processo de voz, que é o único que fala com ele. `/healthz` é a rota sem
  # token do WaCalls. Se há um número conectado, e qual, só a tela diz.
  if ! whatsapp_calls_enabled; then
    add whatsapp_calls "WhatsApp calls" 0 ok "Not installed. To connect a number, install the service in Settings → WhatsApp."
  elif ! running wacalls; then
    add whatsapp_calls "WhatsApp calls" 0 falha "WhatsApp calls (WaCalls) is installed but stopped. Check docker compose -f deploy/docker-compose.yml --profile whatsapp-calls logs --tail 50 wacalls"
  elif [ -z "$(env_get "$ENV_FILE" WACALLS_API_TOKEN)" ]; then
    add whatsapp_calls "WhatsApp calls" 0 falha "WhatsApp calls is running, but its API token is missing, so the voice process cannot connect. Run bash install/update.sh"
  elif ! running voice; then
    add whatsapp_calls "WhatsApp calls" 0 aviso "The voice process is stopped. Start it before checking WhatsApp calls."
  elif dc exec -T voice node -e "fetch('http://wacalls:8080/healthz',{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    add whatsapp_calls "WhatsApp calls" 0 ok "Installed and responding. Check Settings → WhatsApp for connected numbers."
  else
    add whatsapp_calls "WhatsApp calls" 0 falha "WhatsApp calls (WaCalls) is running but does not respond to the voice process. Check docker compose -f deploy/docker-compose.yml --profile whatsapp-calls logs --tail 50 wacalls"
  fi

  # ── Portas UDP na máquina ──
  rtp_start="$(env_get "$ENV_FILE" RTP_START)"; rtp_end="$(env_get "$ENV_FILE" RTP_END)"
  conf_start="$(sed -n 's/^rtpstart=//p' "$GENERATED_DIR/rtp.conf" 2>/dev/null || true)"
  conf_end="$(sed -n 's/^rtpend=//p' "$GENERATED_DIR/rtp.conf" 2>/dev/null || true)"
  if [ "$rtp_start" != "$conf_start" ] || [ "$rtp_end" != "$conf_end" ]; then
    add udp "Local UDP ports" 0 falha "The published audio range ($rtp_start-$rtp_end) differs from the Asterisk range (${conf_start:-?}-${conf_end:-?}), so calls can connect without audio. Run bash install/install.sh to regenerate the configuration."
  elif ! have ss; then
    add udp "Local UDP ports" 0 aviso "Could not check the ports because ss is unavailable"
  elif udp_ports_in_use | grep -qx 5060; then
    add udp "Local UDP ports" 0 ok "5060/udp is open locally and audio uses $rtp_start-$rtp_end/udp. Make a call to verify that traffic passes through the provider."
  else
    add udp "Local UDP ports" 0 falha "5060/udp is closed locally, so the carrier cannot deliver calls"
  fi

  # ── Agente de atualização: é ele que deixa o painel oferecer "atualizar" ──
  # Nunca é falha: sem ele a instalação funciona inteira, e a atualização continua pelo terminal.
  agent_sched=""
  case "$(agent_scheduler)" in
    systemd) if [ -f "$SYSTEMD_DIR/$AGENT_UNIT.timer" ] && systemctl is-enabled --quiet "$AGENT_UNIT.timer" 2>/dev/null; then agent_sched="systemd timer"; fi ;;
    cron) if [ -f "$CRON_DIR/$AGENT_UNIT" ]; then agent_sched="cron"; fi ;;
  esac
  agent_last="$(cat "$AGENT_STATE_DIR/last-ok" 2>/dev/null || true)"
  # Pela entrada, a rota do agente tem de ser recusada pelo Caddy: 404 sem corpo.
  agent_route="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "agent" { print $2 "|" $3; exit }')"
  case "$agent_route" in
    ""|"404|0"|erro*) agent_layer="" ;;   # sem resposta da entrada não há o que dizer aqui: a linha "Web entry point" já acusa
    "404|"*) agent_layer="The dashboard rejected the agent route instead of Caddy. Caddy is still using the pre-update Caddyfile, which it reads at startup. Run docker restart deskvoice-caddy-1" ;;
    *) agent_layer="The agent route returned HTTP ${agent_route%%|*} instead of 404. Caddy is not applying the rule that blocks external access. Run docker restart deskvoice-caddy-1 and, if it persists, bash install/diagnose.sh" ;;
  esac
  if [ -n "$agent_layer" ]; then
    add agent "Update agent" 0 aviso "$agent_layer"
  elif [ -z "$agent_sched" ]; then
    add agent "Update agent" 0 aviso "Unscheduled. Updates are available from the terminal only. To enable dashboard updates, run sudo bash install/agent.sh --install"
  elif [ -n "$(find "$AGENT_STATE_DIR/last-ok" -mmin -5 2>/dev/null)" ]; then
    add agent "Update agent" 0 ok "Scheduled ($agent_sched). Last dashboard contact: $agent_last"
  elif [ -n "$agent_last" ]; then
    add agent "Update agent" 0 aviso "Scheduled ($agent_sched), but it has not reached the dashboard since $agent_last. See deploy/agent/agent.log"
  else
    add agent "Update agent" 0 aviso "Scheduled ($agent_sched), but it has not reached the dashboard yet. Wait one minute and check deploy/agent/agent.log if this persists."
  fi

  # ── Disco ──
  free_mb="$(free_disk_mb "$DEPLOY_DIR")"
  if [ "$free_mb" -lt 1024 ]; then add disk "Disk" 0 falha "Only ${free_mb} MB free. The database may stop writing. Remove old backups from backups/ or add disk space."
  elif [ "$free_mb" -lt 5120 ]; then add disk "Disk" 0 aviso "${free_mb} MB free. Backups and updates may run out of space."
  else add disk "Disk" 0 ok "$((free_mb / 1024)) GB free"; fi

  # ── Log do Asterisk: as versões sem deploy/asterisk/logger.conf gravavam
  #    /var/log/asterisk/messages.log sem teto (20 GB numa instalação). A partir dele o log vai só
  #    para a saída do contêiner, que o Docker limita, mas o arquivo antigo fica no volume do
  #    contêiner: a atualização não apaga dado. Mede de dentro do contêiner, porque o volume é
  #    anônimo e, no disco da VPS, só o root o lê. ──
  if ! running asterisk; then
    add asterisk_log "Asterisk log" 0 aviso "Asterisk is stopped. Start it before checking its log directory."
  else
    log_mb="$(dc exec -T asterisk du -sm /var/log/asterisk 2>/dev/null | awk 'NR == 1 { print $1 }')"
    case "$log_mb" in
      ""|*[!0-9]*) add asterisk_log "Asterisk log" 0 aviso "Could not measure /var/log/asterisk in the container" ;;
      *) if [ "$log_mb" -ge "$ASTERISK_LOG_WARN_MB" ]; then
           add asterisk_log "Asterisk log" 0 aviso "The Asterisk log directory uses ${log_mb} MB. Older releases wrote an uncapped messages.log. This release reports through docker compose -f deploy/docker-compose.yml logs asterisk. To reclaim space by clearing the old log, run docker compose -f deploy/docker-compose.yml exec asterisk truncate -s 0 /var/log/asterisk/messages.log"
         else
           # Desde quando a saída do contêiner guarda: o carimbo da primeira linha que o Docker
           # ainda tem. A leitura para na primeira linha. Sem carimbo legível, o ok fica sem ele.
           log_cid="$(dc ps -q asterisk 2>/dev/null | head -n 1 || true)"
           log_since=""
           if [ -n "$log_cid" ]; then
             log_since="$(docker logs -t "$log_cid" 2>&1 | head -n 1 | sed -n 's/^\([0-9]\{4\}-[0-9][0-9]-[0-9][0-9]\)T\([0-9][0-9]:[0-9][0-9]\)[0-9:.]*Z .*/\1 \2 UTC/p' || true)"
           fi
           add asterisk_log "Asterisk log" 0 ok "${log_mb} MB in /var/log/asterisk. Current logs go to size-limited container output${log_since:+ and date back to $log_since}."
         fi ;;
    esac
  fi

  # ── Firewall: a regra que decide o que entra nas portas que o Docker publica ──
  # A cadeia DOCKER-USER nasce vazia no boot, e quem a repõe é a unit que o `docker-user.sh apply`
  # grava. Por isso "a regra sumiu com a unit ligada" é desvio, e não "instalação sem firewall" — é
  # exatamente o caso em que a porta volta a aceitar de fora sem ninguém notar (medido em
  # 28/11/2026: a unit some, a regra some com o reboot, e nada reclamava). Quem fechou as portas à
  # mão, sem a unit, recebe o comando que fecha e persiste. Não é essencial: o sistema no ar com um
  # firewall aberto é código 2, e não a volta da atualização.
  fw_unit="deskvoice-docker-user.service"
  # As portas do comando que fecha: as que a unit grava, se ela existe; senão, as do SIP e do áudio.
  fw_ports="$(docker_user_unit_specs)"; fw_apply="bash install/docker-user.sh apply ${fw_ports:-5060/udp 10000:10200/udp}"
  fw_root=1; [ "$(id -u 2>/dev/null || echo 0)" = 0 ] || fw_root=0
  if ! command -v iptables >/dev/null 2>&1; then
    # No Debian o iptables mora em /usr/sbin, que só entra no PATH do administrador: sem root, não
    # achar o comando não quer dizer que ele não está instalado.
    if [ "$fw_root" = 0 ]; then
      add firewall "Firewall" 0 aviso "iptables is missing from this user's PATH. On Debian it is in /usr/sbin/iptables, usually only on the administrator PATH. Run sudo bash install/healthcheck.sh"
    else
      add firewall "Firewall" 0 aviso "iptables is unavailable, so rules for published ports could not be read"
    fi
  elif ! fw_chain="$(iptables -w 5 -S DOCKER-USER 2>/dev/null)"; then
    # Quem decide se pode ler é o próprio iptables, não o uid: usuário sem permissão e cadeia
    # ausente (Docker parado) falham no mesmo comando, e a mensagem é o que os separa.
    if [ "$fw_root" = 0 ]; then
      add firewall "Firewall" 0 aviso "Permission denied reading rules for published ports. Run sudo bash install/healthcheck.sh"
    else
      add firewall "Firewall" 0 aviso "The DOCKER-USER chain is missing, so rules for published ports could not be read. Check whether Docker is running."
    fi
  else
    fw_rules="$(printf '%s\n' "$fw_chain" | grep -c -- '--ctorigdstport' || true)"
    # A forma de antes do #426 (--dport, sem conntrack) fecha a porta, mas barra também a resposta de
    # áudio de uma ligação que o Asterisk abriu. O apply troca só a forma exata que a documentação
    # ensinava; a que tem interface ou outro filtro (como -i eth0) o show mostra e manda tirar à mão.
    fw_dport="$(printf '%s\n' "$fw_chain" | grep -- '--dport' | grep -v -- '--ctorigdstport' | grep -cE -- '-j (DROP|REJECT)' || true)"
    fw_fix="The apply command ($fw_apply) replaces only the exact old rule without an interface (-p udp -m udp --dport <port> -j DROP). For other rules, run bash install/docker-user.sh show"
    fw_old="only the old --dport rule, which blocks the port and also blocks return audio, causing one-way audio. $fw_fix"
    # Ao lado da regra do kit, a antiga continua descartando a resposta de áudio: a porta está fechada,
    # mas não está certa. Medido no #653 numa instalação viva, com a voz chegando só de um lado.
    fw_also=""; [ "${fw_dport:-0}" -gt 0 ] && fw_also=". The chain also contains the old --dport rule, which blocks return audio and causes one-way audio. $fw_fix"
    if [ "${fw_rules:-0}" -eq 1 ]; then fw_word=rule; else fw_word=rules; fi
    if systemctl is-enabled "$fw_unit" >/dev/null 2>&1; then
      if [ "${fw_rules:-0}" -gt 0 ] && [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 aviso "Published ports blocked by $fw_rules $fw_word from the install kit. $fw_unit restores them at boot$fw_also"
      elif [ "${fw_rules:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 ok "Published ports blocked by $fw_rules $fw_word from the install kit. $fw_unit restores them at boot."
      elif [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 falha "$fw_unit is enabled, but the DOCKER-USER chain has $fw_old"
      else
        add firewall "Firewall" 0 falha "$fw_unit is enabled, but the DOCKER-USER chain is missing the install kit rule. Published ports are reachable externally. Run $fw_apply"
      fi
    elif [ "${fw_rules:-0}" -gt 0 ]; then
      # A regra ainda está na cadeia, e some no próximo boot: até lá, a porta está fechada.
      if [ -f "$DOCKER_USER_UNIT_FILE" ]; then
        add firewall "Firewall" 0 aviso "Published ports are currently blocked by $fw_rules $fw_word, but $fw_unit is disabled. To keep them blocked at boot, run sudo systemctl enable --now $fw_unit$fw_also"
      else
        add firewall "Firewall" 0 aviso "Published ports are currently blocked by $fw_rules $fw_word, but $fw_unit is missing. To keep them blocked at boot, run $fw_apply$fw_also"
      fi
    elif [ -f "$DOCKER_USER_UNIT_FILE" ]; then
      # A unit foi gravada pelo apply e desligada depois: a instalação fechou as portas um dia.
      if [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 aviso "$fw_unit is installed but disabled, and the DOCKER-USER chain contains $fw_old"
      else
        add firewall "Firewall" 0 aviso "$fw_unit is installed but disabled. The DOCKER-USER chain is missing the install kit rule, so published ports accept external connections. To block them now and at boot, run sudo systemctl enable --now $fw_unit"
      fi
    elif [ "${fw_dport:-0}" -gt 0 ]; then
      add firewall "Firewall" 0 aviso "Published ports have $fw_old"
    else
      add firewall "Firewall" 0 aviso "Published ports have no install kit rule. To block them now and at boot, run $fw_apply"
    fi
  fi
fi

# ── Saída ──
exit_code=0
while IFS='|' read -r _ _ essential state _; do
  [ "$state" = falha ] || continue
  if [ "$essential" = 1 ]; then exit_code=1; elif [ "$exit_code" = 0 ]; then exit_code=2; fi
done <<EOF
$RESULTS
EOF

if [ "$as_json" = 1 ]; then
  printf '%s' "$RESULTS" | awk -F'|' -v code="$exit_code" '
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); gsub(/[\001-\037]/, " ", s); return s }
    BEGIN { printf "{\"exit_code\":%s,\"checks\":[", code }
    NF >= 5 { printf "%s{\"id\":\"%s\",\"name\":\"%s\",\"essential\":%s,\"status\":\"%s\",\"detail\":\"%s\"}", (n++ ? "," : ""), $1, esc($2), ($3 == 1 ? "true" : "false"), $4, esc($5) }
    END { print "]}" }'
else
  printf '%s' "$RESULTS" | while IFS='|' read -r _ name _ state detail; do
    case "$state" in ok) color="$C_GRN" ;; aviso) color="$C_YLW"; state=warn ;; *) color="$C_RED"; state=fail ;; esac
    printf '  %s%-6s%s %-18s %s\n' "$color" "$state" "$C_OFF" "$name" "$detail"
  done
  case "$exit_code" in
    1) printf '\n  An essential service is unavailable. For a report to share with support, run bash install/diagnose.sh\n' ;;
    2) printf '\n  The system is running with a non-essential check failing above.\n' ;;
  esac
fi
exit "$exit_code"
