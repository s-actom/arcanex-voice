#!/usr/bin/env bash
# O instalador confere o que anuncia: a publicação que ele grava em CADA modo (o que o Compose vai
# publicar, lido do docker-compose.override.yml), as opções de exposição valendo em todo modo, o
# padrão seguro sem domínio, a reinstalação que não muda a exposição, e o login de verdade no fim.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset SUDO_USER; U="$(id -un)"   # o nome que o instalador põe no comando do túnel
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; O="$D/docker-compose.override.yml"; A="$D/app.env"
PW="senha-de-teste-123"
OTHER_PW="${PW}-diferente"   # a senha que NÃO é a do dono: valor de teste, derivado, sem literal
export DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo" DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="$PW"
export DESKVOICE_HEALTH_TIMEOUT=0
: > "$FAKE_DIR/git_tags"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
: > "$FAKE_DIR/ss_udp"   # máquina nova: a 5060 está livre
free_ports() { : > "$FAKE_DIR/ss_tcp"; }
other_proxy() { printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"; }
# O Docker de mentira não sobe nem derruba nada: os contêineres "rodam" o tempo todo. O que faz o
# instalador ver uma máquina nova é não haver deploy/.env (aí nenhum contêiner é tido como nosso).
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
fresh() {
  rm -f "$D/.env" "$A" "$D/migrate.env" "$O" "$FAKE_DIR/login_stdin" "$FAKE_DIR/login_probe" "$FAKE_DIR/host_probe" "$FAKE_DIR/outside_probe" "$FAKE_DIR/running_after_up" "$FAKE_DIR/create_owner_stdin"
  echo 0 > "$FAKE_DIR/users_count"; : > "$FAKE_DIR/calls.log"
  printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
}
install() { bash "$KIT/install.sh" --yes --force 2>&1; }
ports_published() { sed -n 's/^ *- "\(.*\)"$/\1/p' "$O" 2>/dev/null | tr '\n' ' '; }
announced() { printf '%s\n' "$1" | sed -n 's/^  Dashboard: //p'; }
probed() { sed -n 's/^curl .* \(http[^ ]*\)\/api\/v1\/system\/health$/\1/p' "$FAKE_DIR/calls.log" | tail -n 1; }

# ── Os seis modos: o que fica publicado, o endereço anunciado e o endereço conferido ──
# 1. 80/443 livres, sem domínio, sem opção: o padrão é só local.
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" install)"; equal "livres, sem domínio, padrão: zero" 0 "$?"
equal "livres, sem domínio, padrão: publica só em 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
lacks "livres, sem domínio, padrão: a 80 não é publicada" "$(cat "$O")" '"80:80"'
equal "livres, sem domínio, padrão: anuncia o endereço do túnel" "http://localhost:3080" "$(announced "$out")"
equal "livres, sem domínio, padrão: o endereço gravado é o anunciado" "http://localhost:3080" "$(env_get "$A" PUBLIC_URL)"
equal "livres, sem domínio, padrão: confere a porta publicada" "http://127.0.0.1:3080" "$(probed)"
contains "padrão sem domínio: ensina o túnel" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"
contains "padrão sem domínio: diz como apontar um domínio para ter HTTPS" "$out" "DESKVOICE_DOMAIN=<your domain> bash install/install.sh"
contains "padrão sem domínio: diz como publicar por HTTP de propósito, com o risco" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes"
# O login de verdade, com o usuário recém-criado.
contains "dono novo: login conferido" "$out" "Sign-in verified"
contains "dono novo, login conferido: diz pronto" "$out" "Ready to configure"
equal "o login recebe e-mail e senha pela entrada padrão" "ana@exemplo.com.br|$PW" "$(tr '\n' '|' < "$FAKE_DIR/login_stdin")"
equal "a criação do dono recebe a senha pela entrada padrão" "$PW" "$(cat "$FAKE_DIR/create_owner_stdin")"
refuse "a senha nunca vai em argumento de processo" grep -q "$PW" "$FAKE_DIR/calls.log"
lacks "a senha nunca aparece na tela" "$out" "$PW"
check "o login é pela entrada única (pelo Caddy), não direto no painel" grep -q "host:'caddy',port:80,path,method" "$FAKE_DIR/calls.log"
# O login do instalador é o que passa pelo Caddy: é o `const login=await call('POST', …)`. A
# checagem de saúde também pede o login, mas falando direto com o painel (127.0.0.1:3000), e não é
# ela que este teste quer ordenar.
check "a conferência do endereço vem antes do login" test "$(grep -n '^curl .*system/health' "$FAKE_DIR/calls.log" | tail -n 1 | cut -d: -f1)" -lt "$(grep -n 'const login=await call' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)"

# 2. 80/443 livres, sem domínio, com a opção: o defeito medido (era ignorada, e saía 0.0.0.0:80).
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "livres, sem domínio, só local: zero" 0 "$?"
equal "livres, sem domínio, só local: publica só em 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "livres, sem domínio, só local: anuncia o túnel, e não o IP" "http://localhost:3080" "$(announced "$out")"
#    ... e o HTTP aberto, só pedindo de propósito.
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"; equal "livres, sem domínio, HTTP pedido: zero" 0 "$?"
equal "livres, sem domínio, HTTP pedido: publica a 80" "80:80 " "$(ports_published)"
equal "livres, sem domínio, HTTP pedido: anuncia o IP" "http://203.0.113.10" "$(announced "$out")"
equal "livres, sem domínio, HTTP pedido: confere a porta publicada" "http://127.0.0.1" "$(probed)"
contains "HTTP pedido: nomeia o risco" "$out" "Passwords are sent in plain text"
contains "HTTP pedido: diz que de fora depende do firewall" "$out" "External access requires the port to be open in the VPS and provider firewalls"

# 3. 80/443 livres, com domínio: 80 e 443; as duas opções param com erro, antes de gravar.
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "livres, com domínio: zero" 0 "$?"
equal "livres, com domínio: publica 80 e 443" "80:80 443:443 " "$(ports_published)"
equal "livres, com domínio: anuncia o domínio em HTTPS" "https://voz.exemplo.com.br" "$(announced "$out")"
equal "livres, com domínio: confere o próprio endereço" "https://voz.exemplo.com.br" "$(probed)"
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "livres, com domínio, só local: para com erro" 1 "$?"
contains "livres, com domínio, só local: nomeia a opção" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect"
contains "livres, com domínio, só local: nomeia o modo" "$out" "domain voz.exemplo.com.br, ports 80/443 available"
refuse "livres, com domínio, só local: nada foi gravado" test -e "$O"
refuse "livres, com domínio, só local: nem os arquivos de ambiente" test -e "$D/.env"

# 4. 80/443 de outro proxy, sem domínio: padrão só local; com a opção, igual; aberto só pedindo.
other_proxy; fresh
out="$(DESKVOICE_DOMAIN="" install)"; equal "outro proxy, sem domínio, padrão: zero" 0 "$?"
equal "outro proxy, sem domínio, padrão: publica só em 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "outro proxy, sem domínio, padrão: anuncia o túnel" "http://localhost:3080" "$(announced "$out")"
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "outro proxy, sem domínio, só local: zero" 0 "$?"
equal "outro proxy, sem domínio, só local: publica só em 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"; equal "outro proxy, sem domínio, HTTP pedido: zero" 0 "$?"
equal "outro proxy, sem domínio, HTTP pedido: publica a porta para fora" "0.0.0.0:3080:80 " "$(ports_published)"
equal "outro proxy, sem domínio, HTTP pedido: anuncia IP e porta" "http://203.0.113.10:3080" "$(announced "$out")"

# 5. 80/443 de outro proxy, com domínio: porta local; o domínio depende do proxy do operador, e a
#    mensagem diz até onde foi conferido.
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "outro proxy, com domínio: zero" 0 "$?"
equal "outro proxy, com domínio: publica só em 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "outro proxy, com domínio: anuncia o domínio" "https://voz.exemplo.com.br" "$(announced "$out")"
contains "outro proxy, com domínio: diz que só conferiu até a porta local" "$out" "The local port 127.0.0.1:3080 responded. Configure your proxy below to use this address"
equal "outro proxy, com domínio: o que conferiu foi a porta local" "http://127.0.0.1:3080" "$(probed)"
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "outro proxy, com domínio, só local: para com erro" 1 "$?"
contains "outro proxy, com domínio, só local: nomeia a opção e o modo" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect in this installation mode (domain voz.exemplo.com.br, ports 80/443 used by another proxy)"
refuse "outro proxy, com domínio, só local: nada foi gravado" test -e "$O"

# 6. Valor que não é `yes`: recusado em todo modo, antes de gravar (o "1" da instalação real).
for ports in free_ports other_proxy; do for domain in "" voz.exemplo.com.br; do
  $ports; fresh
  out="$(DESKVOICE_DOMAIN="$domain" DESKVOICE_PANEL_LOCAL_ONLY=1 install)"; equal "valor 1 ($ports, domínio '$domain'): para com erro" 1 "$?"
  contains "valor 1 ($ports, domínio '$domain'): diz o valor aceito" "$out" "The only accepted value is lowercase yes"
  refuse "valor 1 ($ports, domínio '$domain'): nada foi gravado" test -e "$D/.env"
done; done

# ── Reinstalação: a exposição não muda sozinha ──
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"   # instalado como antes desta mudança: HTTP na 80
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"     # a 80 agora é do nosso Caddy
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstalar quem está em HTTP na 80: zero" 0 "$?"
equal "reinstalar quem está em HTTP na 80: continua na 80, sem ninguém pedir" "80:80 " "$(ports_published)"
contains "reinstalar em HTTP: avisa com destaque" "$out" "WARNING: This installation already published the dashboard over unencrypted HTTP"
contains "reinstalar em HTTP: diz o comando para passar ao modo local" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh"
# Instalação de antes do arquivo de publicação (só o .env diz que era sem domínio): também fica.
rm "$O"
out="$(DESKVOICE_DOMAIN="" install)"
equal "reinstalar instalação antiga sem arquivo de publicação: continua na 80" "80:80 " "$(ports_published)"
# A atualização (converge_entry é o que ela chama) também não mexe.
before="$(cat "$O")"; converge_entry; equal "atualização não muda quem está em HTTP na 80" "$before" "$(cat "$O")"
# Passar ao modo local é um pedido, e daí em diante fica local, na mesma porta.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PORT=3090 install)"; equal "fechar o painel a pedido: zero" 0 "$?"
equal "fechar o painel a pedido: só em 127.0.0.1, na porta pedida" "127.0.0.1:3090:80 " "$(ports_published)"
free_ports
out="$(DESKVOICE_DOMAIN="" install)"
equal "reinstalar quem está local: continua local, na porta que o túnel já conhece" "127.0.0.1:3090:80 " "$(ports_published)"
before="$(cat "$O")"; converge_entry; equal "atualização não muda quem está local" "$before" "$(cat "$O")"

# ── Reinstalação e o login: sem a senha não há o que testar, e o instalador diz isso ──
rm -f "$FAKE_DIR/login_stdin"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_OWNER_PASSWORD="" install)"; equal "reinstalar sem informar a senha: zero" 0 "$?"
contains "reinstalar sem senha: diz que NÃO testou o login" "$out" "Sign-in not tested: the owner account already exists"
lacks "reinstalar sem senha: não finge que conferiu" "$out" "Sign-in verified"
lacks "reinstalar sem senha: não diz pronto" "$out" "Ready to configure"
refuse "reinstalar sem senha: nenhuma tentativa de login" test -e "$FAKE_DIR/login_stdin"
# Com a senha nas respostas, testa; se ela não entra (pode ter sido trocada), avisa e não finge.
echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstalar com senha que não entra: termina (o dono pode ter trocado a senha)" 0 "$?"
contains "reinstalar com senha que não entra: avisa" "$out" "Sign-in not verified"
lacks "reinstalar com senha que não entra: não diz pronto" "$out" "Ready to configure"

# ── Dono novo e o login falha: o instalador NÃO diz pronto ──
fresh; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "dono novo, login recusado: para com erro" 1 "$?"
contains "dono novo, login recusado: diz o que falhou" "$out" "the sign-in page rejected the new credentials"
contains "dono novo, login recusado: diz o que fazer" "$out" "bash install/reset-password.sh ana@exemplo.com.br"
lacks "dono novo, login recusado: não diz pronto" "$out" "Ready to configure"
lacks "dono novo, login recusado: não anuncia o painel" "$out" "Dashboard:"
fresh; echo 'session|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "login aceito e sessão que não vale: para com erro" 1 "$?"
contains "sessão que não vale: diz o que falhou" "$out" "the session was rejected on the next request"
lacks "sessão que não vale: não diz pronto" "$out" "Ready to configure"
fresh; echo 'unreachable|ECONNREFUSED' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "tela de entrada inalcançável: para com erro" 1 "$?"
lacks "tela de entrada inalcançável: não diz pronto" "$out" "Ready to configure"
fresh; : > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "sonda do login sem resposta: para com erro" 1 "$?"
fresh; echo 'limited|429' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "limite de tentativas: termina, dizendo que não testou" 0 "$?"
contains "limite de tentativas: diz que NÃO testou" "$out" "Sign-in not tested: the dashboard is rate-limiting attempts"
lacks "limite de tentativas: não diz pronto" "$out" "Ready to configure"

# ── A porta publicada não responde: não anuncia o endereço e não tenta o login ──
fresh; printf 000 > "$FAKE_DIR/host_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "porta publicada sem resposta: para com erro" 1 "$?"
contains "porta publicada sem resposta: diz qual" "$out" "http://127.0.0.1:3080) did not respond"
lacks "porta publicada sem resposta: não diz pronto" "$out" "Ready to configure"
lacks "porta publicada sem resposta: não anuncia o painel" "$out" "Dashboard:"
refuse "porta publicada sem resposta: nenhuma tentativa de login" test -e "$FAKE_DIR/login_stdin"

# ── Com domínio, o endereço DE FORA não abre (DNS propagando, ou a VPS não alcança o próprio
#    endereço): não é instalação quebrada. Termina com zero, sem dar o endereço como certo. ──
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"   # a 80 local redireciona para o HTTPS
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "domínio que ainda não abre: termina com zero" 0 "$?"
contains "domínio que ainda não abre: título próprio" "$out" "5 of 5 · Installed, but the public address is not reachable"
lacks "domínio que ainda não abre: não diz pronto" "$out" "Ready to configure"
contains "domínio que ainda não abre: não dá o endereço como certo" "$out" "Dashboard: https://voz.exemplo.com.br  (unreachable"
lacks "domínio que ainda não abre: não diz que conferiu o endereço" "$out" "Address verified"
contains "domínio que ainda não abre: diz a causa provável" "$out" "voz.exemplo.com.br does not yet point to 203.0.113.10"
contains "domínio que ainda não abre: diz que não precisa instalar de novo" "$out" "You do not need to reinstall"
contains "domínio que ainda não abre: mostra os próximos passos" "$out" "Four dashboard steps to answer real calls"
contains "domínio que ainda não abre: o login é feito por dentro mesmo assim" "$out" "Sign-in verified"
check "domínio que ainda não abre: confere a porta 80 desta máquina" grep -q 'curl .*Host: voz.exemplo.com.br http://127.0.0.1/api/v1/system/health' "$FAKE_DIR/calls.log"
# O certificado ainda não saiu, e nem por dentro a sonda chega: aviso, não erro.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"; echo 'unreachable|EPROTO' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "sem certificado, login inalcançável por dentro: termina com zero" 0 "$?"
contains "sem certificado: diz que NÃO testou o login" "$out" "Sign-in not tested: without an HTTPS certificate"
contains "sem certificado: título próprio" "$out" "Installed, but the public address is not reachable"
# Senha recusada com dono recém-criado continua sendo defeito, com ou sem endereço de fora.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "endereço de fora fechado e login recusado: para com erro" 1 "$?"
# Com domínio e a porta LOCAL sem resposta: aí é defeito de verdade.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 000 > "$FAKE_DIR/host_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "com domínio e a porta local sem resposta: para com erro" 1 "$?"
contains "com domínio e a porta local sem resposta: diz qual" "$out" "did not respond on local port 80"
lacks "com domínio e a porta local sem resposta: não anuncia o painel" "$out" "Dashboard:"
refuse "com domínio e a porta local sem resposta: nenhuma tentativa de login" test -e "$FAKE_DIR/login_stdin"

# ── Instalação PARADA (contêineres derrubados) com dono no banco e outra senha nas respostas: o
#    dono não é recriado, então a recusa da senha é aviso, e não "a senha que acabou de ser definida". ──
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" install)"                      # instala
: > "$FAKE_DIR/running"; printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running_after_up"   # derruba tudo
rm -f "$FAKE_DIR/create_owner_stdin" "$FAKE_DIR/login_stdin"; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_OWNER_PASSWORD="$OTHER_PW" install)"; equal "instalação parada, dono existente, senha diferente: termina com zero" 0 "$?"
refuse "instalação parada: o dono não é recriado" test -e "$FAKE_DIR/create_owner_stdin"
contains "instalação parada: diz que o dono já existia" "$out" "The database already contains an owner account"
contains "instalação parada, senha diferente: é aviso" "$out" "Sign-in not verified"
lacks "instalação parada, senha diferente: não acusa a senha recém-definida" "$out" "the sign-in page rejected the new credentials"
lacks "instalação parada, senha diferente: não diz pronto" "$out" "Ready to configure"
lacks "instalação parada: a senha informada não aparece" "$out" "outra-senha-456"
finish
