#!/usr/bin/env bash
# install.sh --dry-run: percorre tudo, decide tudo e não altera nada.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset SUDO_USER; U="$(id -un)"   # o nome que o instalador põe no comando do túnel

export DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo"
export DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
snapshot() { (cd "$SANDBOX" && find deploy backups -type f 2>/dev/null | sort | while read -r f; do echo "$f $(cksum < "$f")"; done); }
mutating_calls() { grep -cE '(^| )(up|run|pull|build|stop|down|exec|tag|rmi|network) ' "$FAKE_DIR/calls.log"; }

# Caso 1: VPS atrás de NAT, 80/443 de outro proxy.
echo 10.0.0.5 > "$FAKE_DIR/iface_ip"
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:3080 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"
: > "$FAKE_DIR/ss_udp"
before="$(snapshot)"
out="$(bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "simulação sai com zero" 0 "$status"
equal "simulação não cria nem altera arquivo" "$before" "$(snapshot)"
refuse "simulação não cria deploy/.env" test -e "$DESKVOICE_DEPLOY_DIR/.env"
refuse "simulação não cria app.env" test -e "$DESKVOICE_DEPLOY_DIR/app.env"
refuse "simulação não cria arquivos do Asterisk" test -e "$DESKVOICE_DEPLOY_DIR/asterisk/generated"
equal "simulação não manda o Docker alterar nada" 0 "$(mutating_calls)"
contains "avisa que é simulação" "$out" "DRY RUN: no changes will be made"
contains "diz que agendaria o agente de atualização" "$out" "schedule the update agent to run once a minute (systemd timer deskvoice-agent.timer"
refuse "simulação não grava o agendamento do agente" test -e "$DESKVOICE_SYSTEMD_DIR/deskvoice-agent.timer"
equal "simulação não chama o systemd" 0 "$(grep -c '^systemctl ' "$FAKE_DIR/calls.log")"
contains "explica o NAT" "$out" "behind the provider router (NAT)"
contains "manda liberar as portas UDP no provedor" "$out" "5060/udp   and   10000-10200/udp"
contains "não disputa 80/443" "$out" "Ports 80/443 are already in use"
contains "escolhe porta local livre, pulando a ocupada" "$out" "127.0.0.1:3081"
lacks "com domínio atrás de outro proxy: não há segunda porta" "$out" "3082"
contains "com domínio atrás de outro proxy: uma porta para painel e voz" "$out" "the only published port"
contains "com domínio atrás de outro proxy: o domínio inteiro vai para a porta única" "$out" "route all requests for voz.exemplo.com.br to 127.0.0.1:3081 through the existing proxy with WebSocket support"
contains "é honesto sobre o que não consegue provar" "$out" "Use the test on the Phone line page to verify your first call."
contains "anuncia o endereço do painel" "$out" "https://voz.exemplo.com.br"
lacks "senha do dono não aparece na saída" "$out" "senha-de-teste-123"

# Caso 2: IP direto, portas livres, sem domínio.
echo 203.0.113.10 > "$FAKE_DIR/iface_ip"; : > "$FAKE_DIR/ss_tcp"
out="$(DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run --yes 2>&1)"
contains "IP direto na placa" "$out" "assigned directly to this machine"
# O padrão sem domínio é o seguro: a tela de entrada não vai para a internet sem HTTPS.
contains "sem domínio, 80/443 livres: o padrão publica só nesta máquina" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
lacks "sem domínio, 80/443 livres: o padrão não usa a porta 80" "$out" "on port 80 over public HTTP"
contains "sem domínio: o endereço é o do túnel" "$out" "Dashboard address would be: http://localhost:3080"
lacks "sem domínio: o padrão não anuncia o IP" "$out" "http://203.0.113.10"
contains "sem domínio: ensina o túnel" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"
contains "sem domínio: diz como ter HTTPS" "$out" "point a domain to 203.0.113.10"
contains "diz que vai provar o login antes de dizer pronto" "$out" "verify sign-in before reporting readiness"
# Publicar por HTTP pelo IP só pedindo de propósito, e o risco é nomeado.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "HTTP pedido de propósito: zero" 0 "$?"
contains "HTTP pedido de propósito: publica a 80" "$out" "on port 80 over public HTTP"
contains "HTTP pedido de propósito: nomeia o risco" "$out" "Passwords are sent in plain text"
contains "HTTP pedido de propósito: usa o IP" "$out" "Dashboard address would be: http://203.0.113.10"
# A opção vale em todo modo: aqui (80/443 livres) ela era ignorada em silêncio.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "só local com 80/443 livres: zero" 0 "$?"
contains "só local com 80/443 livres: publica só nesta máquina" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
for bad in 1 true sim no YES; do
  out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY="$bad" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "80/443 livres: o valor '$bad' é recusado, e não ignorado" 1 "$?"
  contains "80/443 livres, valor '$bad': diz o valor aceito" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes"
done
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=1 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "HTTP com valor estranho: recusa" 1 "$?"
contains "HTTP com valor estranho: diz o valor aceito" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "as duas opções juntas: recusa" 1 "$?"
contains "as duas opções juntas: diz que são opostas" "$out" "request conflicting dashboard access modes"
# Com domínio as duas opções não têm efeito: param com erro que nomeia a opção e o modo.
out="$(DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "só local com domínio (80/443 livres): recusa" 1 "$?"
contains "só local com domínio: nomeia a opção" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect"
contains "só local com domínio: nomeia o modo" "$out" "domain voz.exemplo.com.br, ports 80/443 available"
out="$(DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "HTTP com domínio: recusa" 1 "$?"
contains "HTTP com domínio: nomeia a opção e o modo" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes has no effect in this installation mode (domain voz.exemplo.com.br, ports 80/443 available)"
out="$(DESKVOICE_PANEL_PORT=3090 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "porta local com domínio nas 80/443: recusa" 1 "$?"
contains "porta local sem efeito: nomeia a opção" "$out" "DESKVOICE_PANEL_PORT=3090 has no effect"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PORT=3090 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "porta local sem domínio: vale" 0 "$?"
contains "porta local sem domínio: é a pedida" "$out" "127.0.0.1:3090"

# Caso 3: porta de telefonia ocupada é dita com a causa.
printf 'UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*\nUNCONN 0 0 0.0.0.0:10100 0.0.0.0:*\n' > "$FAKE_DIR/ss_udp"
out="$(bash "$KIT/install.sh" --dry-run --yes 2>&1)"
contains "acusa a 5060 ocupada" "$out" "5060/udp is already in use"
contains "acusa porta da faixa de áudio ocupada" "$out" "Another process is using audio ports: 10100"
: > "$FAKE_DIR/ss_udp"

# Caso 4: resposta inválida para sem alterar nada, dizendo qual variável corrigir.
out="$(DESKVOICE_OWNER_EMAIL="nao-e-email" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "resposta inválida sai com erro" 1 "$status"
contains "diz qual resposta está errada" "$out" "DESKVOICE_OWNER_EMAIL"
out="$(DESKVOICE_OWNER_PASSWORD="curta" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "senha curta sai com erro" 1 "$status"
lacks "a senha recusada não é repetida na tela" "$out" "curta\""

# Caso 5: respostas vindas de arquivo; linha que não é DESKVOICE_* é ignorada, nunca executada.
printf 'DESKVOICE_DOMAIN=arquivo.exemplo.com.br\ntouch %s/pwned\nPATH=/nada\n' "$SANDBOX" > "$SANDBOX/answers.env"
out="$(bash "$KIT/install.sh" --dry-run --yes --answers "$SANDBOX/answers.env" 2>&1)"
contains "lê a resposta do arquivo" "$out" "https://arquivo.exemplo.com.br"
refuse "arquivo de respostas não é executado" test -e "$SANDBOX/pwned"
# Sem domínio, com 80/443 de outro proxy: o padrão também é só local. Aberto pelo IP, só pedindo.
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"
out="$(DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "sem domínio: simulação sai com zero" 0 "$?"
contains "sem domínio, outro proxy: o padrão publica só nesta máquina" "$out" "127.0.0.1:3080"
lacks "sem domínio, outro proxy: o padrão não publica para fora" "$out" "0.0.0.0:3080"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "outro proxy, HTTP pedido: zero" 0 "$?"
contains "outro proxy, HTTP pedido: publica para fora" "$out" "0.0.0.0:3080"
lacks "outro proxy, HTTP pedido: não há segunda porta" "$out" "3081"
contains "outro proxy, HTTP pedido: avisa que o microfone não abre pelo IP" "$out" "browser microphone access requires HTTPS"
contains "outro proxy, HTTP pedido: avisa que não há HTTPS" "$out" "Passwords are sent in plain text"
out="$(DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "só local com domínio (outro proxy): recusa" 1 "$?"
contains "só local com domínio (outro proxy): nomeia o modo" "$out" "domain voz.exemplo.com.br, ports 80/443 used by another proxy"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "só local: simulação sai com zero" 0 "$?"
contains "só local: publica só na própria máquina" "$out" "127.0.0.1:3080"
lacks "só local: não publica para fora" "$out" "0.0.0.0:3080"
contains "só local: ensina o túnel com UMA porta" "$out" "ssh -L 3080:127.0.0.1:3080 $U@"
lacks "só local: o túnel não pede segunda porta" "$out" "3081"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=talvez bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "só local com valor estranho: recusa" 1 "$?"
contains "só local com valor estranho: diz o que vale" "$out" "DESKVOICE_PANEL_LOCAL_ONLY"
# Modo com perguntas (sem --yes), respostas pela entrada padrão: domínio, empresa, nome, e-mail
# (Enter mantém o que veio nas variáveis), senha, senha de novo e, por fim, a pergunta nova.
: > "$FAKE_DIR/ss_tcp"
answers() { printf '\n\n\n\n%s\n%s\n%s\n' senha-de-teste-123 senha-de-teste-123 "$1"; }
out="$(answers "" | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"; equal "interativo, Enter na pergunta do HTTP: zero" 0 "$?"
contains "interativo: a pergunta existe e nomeia o risco" "$out" "sends your password without encryption"
contains "interativo, Enter: fica só local" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
lacks "interativo, Enter: não publica a 80" "$out" "on port 80 over public HTTP"
out="$(answers n | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"
contains "interativo, n: fica só local" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
for answer in y yes s sim; do
  out="$(answers "$answer" | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"
  equal "Interactive HTTP confirmation accepts '$answer'" 0 "$?"
  contains "Reply '$answer' publishes over HTTP" "$out" "on port 80 over public HTTP"
  contains "Reply '$answer' prints the IP address" "$out" "Dashboard address would be: http://203.0.113.10"
done
# Com domínio a pergunta não aparece.
out="$(answers "" | bash "$KIT/install.sh" --dry-run 2>&1)"
lacks "interativo com domínio: a pergunta do HTTP não aparece" "$out" "Publish the dashboard on the internet over HTTP"
lacks "interativo: a senha não aparece" "$out" "senha-de-teste-123"
# DESKVOICE_APPLY_UFW e DESKVOICE_VERSION com --build: conferidos também na simulação.
for bad in 1 sim talvez YES; do
  out="$(DESKVOICE_APPLY_UFW="$bad" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "ufw: o valor '$bad' é recusado, e não ignorado" 1 "$?"
  contains "ufw, valor '$bad': diz o valor aceito" "$out" "DESKVOICE_APPLY_UFW=yes"
done
out="$(DESKVOICE_APPLY_UFW=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "ufw inativo e yes: simulação sai com zero" 0 "$?"
contains "Inactive ufw: explains why the option had no effect" "$out" "DESKVOICE_APPLY_UFW=yes had no effect because ufw is inactive"
out="$(DESKVOICE_VERSION=0.2.0 bash "$KIT/install.sh" --dry-run --yes --build 2>&1)"; equal "versão com --build na simulação: recusa" 1 "$?"
contains "versão com --build na simulação: nomeia as duas" "$out" "DESKVOICE_VERSION=0.2.0 and --build"
equal "nenhuma simulação alterou arquivo" "$before" "$(snapshot)"
equal "nenhuma simulação mandou o Docker alterar nada" 0 "$(mutating_calls)"
finish
