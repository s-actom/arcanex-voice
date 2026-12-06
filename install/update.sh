#!/usr/bin/env bash
# Update Arcanex Voice. The updater verifies a backup first and rolls back if the new version is unhealthy.
#
#   bash install/update.sh             update to the latest release
#   bash install/update.sh --to 0.3.0   update to a specific version
#   --yes                              skip the confirmation prompt
#
# The updater prints the current and target versions, verifies the backup, applies migrations,
# and checks health. If an essential service fails, it restores the prior version and database.
#
# If the target images cannot be downloaded, the update stops before changing the installation.
# The updater only uses published images.
#
# The installed updater chooses the target, creates the backup, checks out the new code, and
# hands off to the target version's update.sh with --resume. That runs configuration migrations
# and other setup from the target version instead of the old script already in memory.
# The previous version sets DESKVOICE_UPDATE_* variables, so preserve existing names and meaning
# and give any new variable a default.
#
#
# nem de sentido; variável nova entra com padrão.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

# Tudo dentro de uma função: o bash lê o arquivo aos poucos, e a troca de versão reescreve
# este próprio script no meio da execução. Assim ele já está inteiro na memória.
# shellcheck disable=SC2034  # ASSUME_YES é lida por confirm(), no _common.sh
main() {

target=""; ASSUME_YES=0; resume=0
while [ $# -gt 0 ]; do
  case "$1" in
    --to) target="${2:-}"; shift ;;
    --yes|-y) ASSUME_YES=1 ;;
    # Uso interno: é como o atualizador da versão anterior passa a vez a este.
    --resume) resume=1 ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Use --to <version>, --yes, or both." ;;
  esac
  shift
done
require_install
docker info >/dev/null 2>&1 || die "Could not reach Docker." "Check if Docker is running with sudo systemctl start docker."

is_git=0; if is_clone; then is_git=1; fi
previous_commit=""; backup_dir=""; entry_was_ok=0

if [ "$resume" = 1 ]; then
  # Continuação: o backup, a troca do código e as conferências já foram feitos pela versão anterior.
  current="${DESKVOICE_UPDATE_FROM:-}"; previous_commit="${DESKVOICE_UPDATE_FROM_REF:-}"
  backup_dir="${DESKVOICE_UPDATE_BACKUP:-}"; entry_was_ok="${DESKVOICE_UPDATE_ENTRY_WAS_OK:-0}"
  target="$(version_of_tag "$target")"
  { [ -n "$current" ] && is_version "$target" && [ -f "$backup_dir/manifest.txt" ]; } \
    || die "--resume is for internal updater use and requires the original version, target version, and backup." "Run without this option: bash install/update.sh"
else

# Pode ser um número, `local` (imagens construídas aqui) ou o que uma instalação de antes do
# formato único gravou (um canal, ou o número com `v`). Qualquer coisa diferente do alvo converge.
current="$(env_get "$ENV_FILE" DESKVOICE_VERSION)"

step "Versions"
if [ -z "$target" ]; then
  [ "$is_git" = 1 ] || die "Could not find the latest release because this directory is not a Git checkout." "Specify a version: bash install/update.sh --to <version>"
  fetch_versions || die "Could not look up published releases." "Check the VPS connection with git -C $REPO_DIR fetch --tags origin, or specify the version with bash install/update.sh --to <version>."
  target="$(latest_version)"
  [ -n "$target" ] || die "There are no published releases to update to." "Run again after a release is published, or specify one with bash install/update.sh --to <version>."
fi
# Aceita o número (0.3.0) e a tag do git (v0.3.0); daqui em diante é sempre o número.
target="$(version_of_tag "$target")"
is_version "$target" || die "Invalid version '$target'." "Enter a version number such as 0.3.0."
target_tag="$(tag_of_version "$target")"
info "Current: $current"
info "Target:  $target"
if [ "$current" = "$target" ]; then
  # Quem chegou a esta versão pelo atualizador de uma versão sem agente ganha o agente aqui.
  converge_agent
  # E quem chegou a ela sem as chaves dos serviços de WhatsApp ganha as chaves.
  converge_whatsapp_keys
  ok "This installation is already on version $target."
  exit 0
fi

if [ "$is_git" = 1 ]; then
  [ -z "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ] \
    || die "The checkout has local edits that the update could overwrite." "Check git status. Save or revert your edits before trying again."
  previous_commit="$(git -C "$REPO_DIR" symbolic-ref -q --short HEAD || git -C "$REPO_DIR" rev-parse HEAD)"
  git -C "$REPO_DIR" fetch --tags --quiet origin || warn "Could not fetch releases from GitHub. Continuing with the local tags."
  git -C "$REPO_DIR" rev-parse --verify --quiet "refs/tags/$target_tag" >/dev/null \
    || die "Version $target does not exist in this repository. Tag $target_tag is missing." "List versions with git tag --list and run again with --to <version>."
fi
# Em ARM, a versão alvo tem de ter imagem arm64 (as de antes da 0017 não têm). Pergunta antes do
# backup: sem isso, a frase clara vira o erro cru do `docker pull`, depois de um backup à toa.
arch="$(uname -m)"
case "$arch" in aarch64|arm64)
  arm64_rc=0; published_arm64 "$target" || arm64_rc=$?
  case "$arm64_rc" in
    0) ;;
    1) die "$(no_arm64_image "$target" "$arch") No changes were made. The installation remains on version $current." "Update to a release with an ARM image, or build $target on this machine with: git -C $REPO_DIR checkout $target_tag && bash install/install.sh --build" ;;
    *) warn "Could not check the registry for an ARM image for version $target. If the download fails, the installation will stay on its current version." ;;
  esac ;;
esac
missing_network="$(missing_proxy_network)"
[ -z "$missing_network" ] || die "The configured proxy network $missing_network is missing. Services could not start after the update without it. No changes were made." "Start the other system to recreate the network, then try again. To remove the network mapping, run DESKVOICE_PROXY_NETWORK=off bash install/install.sh."
confirm "Update from $current to $target? The updater backs up first and rolls back if the update fails." \
  || die "Update canceled. No changes were made." "Run the updater again when ready."

step "Creating a backup before updating"
# Na atualização pela tela, este backup tem de vir DEPOIS de o agente aceitar o pedido (o agente
# só chama este script com o pedido já em `running`). Se a atualização voltar, o banco é
# restaurado daqui: ele precisa conter o pedido em `running`, para o resultado que o agente
# entrega depois encontrar o que fechar. Não mova o backup para antes da conversa com o painel.
backup_dir="$(bash "$KIT_DIR/backup.sh" | tee /dev/stderr | tail -n 1)" \
  || die "Backup failed. The update did not start and no changes were made." "Resolve the backup error with bash install/backup.sh, then run the updater again."
[ -f "$backup_dir/manifest.txt" ] || die "The backup manifest is missing from '$backup_dir'. A verified backup is required." "Run bash install/backup.sh and check the error."

# Guarda as imagens atuais com outro nome, para a volta não depender de baixar nem de reconstruir.
for service in $APP_SERVICES; do
  docker tag "$(image_ref "$service" "$current")" "$(image_ref "$service" rollback)" 2>/dev/null || true
done
fi   # fim do que só a versão anterior faz

apply_version() {  # apply_version <versão> <commit ou tag do código>
  if [ "$is_git" = 1 ] && [ -n "$2" ]; then git -C "$REPO_DIR" checkout --quiet "$2" || return 1; fi
  env_set "$ENV_FILE" DESKVOICE_VERSION "$1"
}
# A entrada única não é peça essencial em termos absolutos (certificado que ainda não saiu daria
# volta falsa). Mas se ela respondia ANTES da atualização e parou DEPOIS, a atualização quebrou o
# caminho de quem usa o painel: conta como falha e volta.
# Olha SÓ a linha da entrada. O código de saída da checagem não entra: ele é 2 quando qualquer peça
# não essencial falha (uma linha recusada pela operadora, por exemplo), e num pipe com `pipefail`
# isso fazia esta função dizer "a entrada não respondia" e desligava a volta por regressão.
entry_ok() {
  local report re='"id":"entry"[^}]*"status":"ok"'
  report="$(NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --json 2>/dev/null || true)"
  [[ "$report" =~ $re ]]
}
wait_healthy() {
  local waited=0 timeout="${DESKVOICE_HEALTH_TIMEOUT:-240}"
  until NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential >/dev/null 2>&1 && { [ "$entry_was_ok" = 0 ] || entry_ok; }; do
    [ "$waited" -lt "$timeout" ] || return 1
    sleep 5; waited=$((waited + 5))
  done
}
roll_back() {  # roll_back "<o que falhou>"
  fail "$1"
  step "Rolling back to version $current"
  NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential 2>&1 | sed 's/^/  /' >&2 || true
  local problems=""
  apply_version "$current" "$previous_commit" || problems="$problems could not check out the previous commit $previous_commit;"
  # A configuração do Asterisk volta a ser a dos modelos da versão anterior (em subshell: uma falha
  # aqui entra na lista de problemas, sem interromper a volta). Com --rollback: a versão anterior
  # pode não ter o modelo do modules.conf ou do logger.conf (ver render_asterisk_config). A checagem que a volta usa
  # (wait_healthy) já é a da versão anterior: roda num bash novo, que lê o arquivo do disco.
  ( render_asterisk_config --rollback ) >/dev/null 2>&1 || problems="$problems could not regenerate Asterisk configuration for $current;"
  for service in $APP_SERVICES; do
    docker tag "$(image_ref "$service" rollback)" "$(image_ref "$service" "$current")" 2>/dev/null || true
  done
  # O banco pode já ter recebido migrations da versão nova: volta ao estado do backup.
  bash "$KIT_DIR/restore.sh" --yes "$backup_dir" || problems="$problems database restore failed;"
  dc up -d --remove-orphans >/dev/null 2>&1 || problems="$problems services failed to start;"
  # Como na ida: o Caddy que ficou de pé ainda lê o Caddyfile da versão de destino até reiniciar.
  dc restart caddy >/dev/null 2>&1 || true
  # E o Asterisk volta a usar a configuração da versão anterior, regerada acima.
  converge_asterisk
  if [ -z "$problems" ] && wait_healthy; then
    die "The update to $target failed and rolled back to version $current. The database was restored from $backup_dir. The services are responding." "Changes made during the update attempt were lost. Run bash install/diagnose.sh and attach the report to an issue about the rollback from $target."
  fi
  die "The update to $target failed, and rollback to $current did not complete:${problems:- the previous version did not respond after rollback.}" "Your data is in the backup at $backup_dir. Run bash install/diagnose.sh and share the report when asking for help before making other changes."
}
# Cada versão deixa no servidor cerca de 2 GB de imagens que mais nada usa. Só roda depois de tudo
# responder e de a etiqueta `rollback` sair: a volta desta execução usa aquela etiqueta, e não
# estas. Ficam a versão que roda e a de onde se acabou de sair, para descer sem internet. A
# `local`, construída nesta máquina, sai mesmo sendo a de onde se saiu: a instalação passou a rodar
# a imagem publicada. Só as três imagens do Arcanex Voice, por nome exato, e `docker rmi` sem força:
# ele recusa imagem que algum contêiner usa, e essa recusa é a trava. Nunca `prune`. Falha é aviso.
# As imagens de terceiros (WAHA, WaCalls, Caddy...) que o Compose da versão de onde se saiu fixava
# por resumo e o da nova não fixa mais: a troca de imagem de um serviço deixava a antiga no disco
# (issue #163; a do WAHA tem mais de 3 GB). Só a referência exata, com resumo, que o próprio
# Arcanex Voice fixou: imagem de outro sistema nesta VPS não entra nem por nome parecido. `docker rmi`
# sem força recusa a que algum contêiner usa. Ao contrário das do Arcanex Voice, a da versão de onde se
# saiu não fica: voltar a ela pede internet para baixá-la de novo. Falha é aviso.
pinned_images() { sed -nE 's/^[[:space:]]*image:[[:space:]]*(\$\{[A-Z_]+:-)?([^}[:space:]]+@sha256:[0-9a-f]{64})\}?[[:space:]]*$/\2/p' | sort -u; }
remove_unpinned_images() {
  local before after ref out removed=""
  [ -n "$previous_commit" ] || return 0
  before="$(git -C "$REPO_DIR" show "$previous_commit:deploy/docker-compose.yml" 2>/dev/null | pinned_images)"
  after="$(pinned_images < "$DEPLOY_DIR/docker-compose.yml")"
  for ref in $before; do
    if printf '%s\n' "$after" | grep -qxF "$ref"; then continue; fi
    if out="$(docker rmi "$ref" 2>&1)"; then removed="$removed $ref"; continue; fi
    case "$out" in
      *"No such image"*) ;;
      *) warn "The update completed, but unused image $ref could not be removed. Check for containers using it with: docker ps -a --filter ancestor=$ref" ;;
    esac
  done
  [ -n "$removed" ] || return 0
  ok "Removed third-party images no longer used by version $target to free disk space:"
  for ref in $removed; do info "  $ref"; done
  info "Rolling back to $current requires an internet connection to download them again."
}

remove_old_images() {
  local service repo tags tag ref removed="" local_removed=0
  for service in $APP_SERVICES; do
    repo="$(image_repo "$service")"
    if ! tags="$(docker image ls --format '{{.Tag}}' "$repo" 2>/dev/null)"; then
      warn "Could not list old images for $repo. They will remain on disk."; continue
    fi
    for tag in $tags; do
      if [ "$tag" = "$target" ] || [ "$tag" = "<none>" ]; then continue; fi
      if [ "$tag" = "$current" ] && [ "$current" != "$LOCAL_VERSION" ]; then continue; fi
      ref="$(image_ref "$service" "$tag")"
      if docker rmi "$ref" >/dev/null 2>&1; then
        removed="$removed $ref"
        if [ "$tag" = "$LOCAL_VERSION" ]; then local_removed=1; fi
      else
        warn "The update completed, but the old image $ref could not be removed. Check for containers using it with: docker ps -a --filter ancestor=$ref"
      fi
    done
  done
  [ -n "$removed" ] || return 0
  ok "Removed old Arcanex Voice images to free disk space:"
  for ref in $removed; do info "  $ref"; done
  if [ "$current" != "$LOCAL_VERSION" ]; then info "The image for $current stays on disk for an offline rollback."; fi
  if [ "$local_removed" = 1 ]; then
    info "Removed the locally built image. The installation now runs the published $target image. To use a local build again, run bash install/install.sh --build."
  fi
}

if [ "$resume" = 0 ]; then
  if entry_ok; then entry_was_ok=1; fi
  step "Switching to version $target"
  if [ -n "$previous_commit" ]; then
    git -C "$REPO_DIR" checkout --quiet "refs/tags/$target_tag" || die "Could not check out version $target. No changes were made. The installation remains on version $current." "Check git -C $REPO_DIR status and try again."
    # O código no disco agora é o da versão de destino: a vez passa ao atualizador dela. Antes,
    # confere que ele ao menos carrega; se não, o código volta e nada mais foi tocado.
    if grep -q 'DESKVOICE_UPDATE_FROM' "$KIT_DIR/update.sh" 2>/dev/null; then
      if ! bash -n "$KIT_DIR/update.sh" || ! bash -n "$KIT_DIR/_common.sh"; then
        git -C "$REPO_DIR" checkout --quiet "$previous_commit" || true
        die "The updater for version $target could not load. See the syntax error above. No changes were made. The installation remains on version $current." "Open an issue with the original and target versions."
      fi
      export DESKVOICE_UPDATE_FROM="$current" DESKVOICE_UPDATE_FROM_REF="$previous_commit" DESKVOICE_UPDATE_BACKUP="$backup_dir" DESKVOICE_UPDATE_ENTRY_WAS_OK="$entry_was_ok"
      exec bash "$KIT_DIR/update.sh" --resume --to "$target" --yes
    fi
    # Versão de destino anterior a este mecanismo: segue com o que está na memória, como antes.
  fi
fi
env_set "$ENV_FILE" DESKVOICE_VERSION "$target"
# Quem vem de uma versão sem o WhatsApp por QR Code ganha aqui a chave que painel, voz e rotinas
# vão receber (o serviço em si só sobe se alguém o instalar pela tela). Em ARM, é este passo que
# diz ao Compose qual é a imagem do WAHA. O mesmo para as chaves da ligação pelo WhatsApp (WaCalls).
ensure_waha || true
ensure_wacalls || true
# As imagens vêm antes de qualquer outra mudança. Sem elas não há atualização, e construir aqui
# não é saída: até este ponto só a versão foi trocada, então basta voltá-la. O banco e os
# serviços não foram tocados.
# shellcheck disable=SC2086
if pull_output="$(dc pull -q $APP_SERVICES 2>&1)"; then ok "Pulled the images for version $target"
else
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not pull the images for version $target or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not pull the images for version $target. See the Docker error above. The installation remains on version $current and the database is unchanged." "Check the VPS connection and ghcr.io status. If the version just shipped, wait a few minutes for the images. Try docker pull $(image_ref panel "$target") before rerunning bash install/update.sh."
fi
# Só em instalação que ligou o WhatsApp pela tela: o WAHA é peça de terceiros, vinda de outro
# registro. Baixar agora, e não no `up`, faz a falta dele parar a atualização aqui, onde só a
# versão foi trocada, em vez de provocar a volta inteira depois que o banco já recebeu as
# migrations. Instalação sem o serviço não baixa nada.
if whatsapp_enabled && ! pull_output="$(dc pull -q waha 2>&1)"; then
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not pull the WhatsApp service image (WAHA) or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not pull the WhatsApp service image (WAHA). See the Docker error above. The installation remains on version $current and the database is unchanged." "Check the VPS connection and Docker Hub status. If Docker Hub rate-limited the download, wait an hour. Check disk space with df -h because the image uses about 3.2 GB. Then rerun bash install/update.sh."
fi
# If enabled, build WaCalls from pinned local source before changing the database.
if whatsapp_calls_enabled && ! pull_output="$(wacalls_build 2>&1)"; then
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not build the WhatsApp calls image (WaCalls) or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not build the WhatsApp calls image (WaCalls). See the Docker error above. The installation remains on version $current and the database is unchanged." "Check Docker storage and the build output before rerunning bash install/update.sh."
fi
render_asterisk_config
# Instalação de antes da entrada única: o Caddy passa a ser a única porta publicada, na mesma
# porta que o painel já usava. Em instalação já no formato atual, não muda nada.
converge_entry
# O endereço das imagens deixou de ser gravado por instalação: a fonte única é deploy/images.env.
env_unset "$ENV_FILE" DESKVOICE_IMAGE_PREFIX
# O painel que vai subir já recebe o segredo do agente de atualização.
ensure_agent_token || true

step "Applying database changes"
# shellcheck disable=SC2086
dc stop $APP_SERVICES >/dev/null 2>&1 || true
dc run --rm migrate || roll_back "Database migrations for version $target failed."
ok "Database updated"

step "Starting and checking services"
dc up -d --remove-orphans || roll_back "Services for version $target failed to start."
# O Caddyfile é montado como arquivo, e a troca de versão o substitui por outro: o contêiner que
# já estava de pé só passa a ler o novo ao reiniciar.
dc restart caddy >/dev/null 2>&1 || true
# Os arquivos do Asterisk regravados acima: o que mudou é recarregado, sem derrubar ligação em
# andamento. Reinicia só se recarregar não basta (ver converge_asterisk).
converge_asterisk
wait_healthy || roll_back "Version $target started, but an essential service stopped responding or the dashboard became unreachable at its previous address."

for service in $APP_SERVICES; do docker rmi "$(image_ref "$service" rollback)" >/dev/null 2>&1 || true; done
# Instalação que veio de uma versão sem agente passa a tê-lo; nas outras, só confere.
install_agent_schedule
ok "Updated to $target. All essential services are responding."
# Pelo caminho de quem usa: a porta publicada. Não provoca volta (a regra da volta é a de cima,
# pela entrada de dentro da rede), mas a atualização não termina calada sobre isso.
probe_url="$(published_probe_url "$(env_get "$APP_ENV_FILE" PUBLIC_IP)")"
reach="$(probe_published "$probe_url")"
if [ "$reach" = 200 ]; then ok "The dashboard responds through the published port ($probe_url)"
elif [ -n "$reach" ]; then warn "Services respond, but the published dashboard port (${probe_url:-none}) did not answer this check (response: $reach). Open the dashboard in your browser and run bash install/healthcheck.sh."
else warn "The published dashboard port could not be checked because curl is unavailable. Try opening the dashboard in your browser."; fi
remove_old_images || warn "The update completed. Cleanup of old images stopped early."
remove_unpinned_images || warn "The update completed. Cleanup of third-party images stopped early."
# Perto do fim de propósito: a tela mostra só o fim da saída, e esta linha é a prova de que quem
# terminou foi o atualizador da versão de destino, e não o que estava instalado.
if [ "$resume" = 1 ]; then info "The updater from version $target took over the update from $current."; fi
info "Backup taken before the update: $backup_dir"
info "Full report: bash install/healthcheck.sh"
}
main "$@"
