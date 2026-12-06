#!/usr/bin/env bash
# diagnose.sh prepares a support file without including secrets.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"

pg="$(env_get "$D/.env" POSTGRES_PASSWORD)"; app="$(env_get "$D/migrate.env" APP_DB_PASSWORD)"; sys="$(env_get "$D/migrate.env" SYSTEM_DB_PASSWORD)"
key="$(env_get "$D/app.env" DESKVOICE_SECRET_KEY)"; token="$(env_get "$D/app.env" INTERNAL_TOKEN)"; ari="$(env_get "$D/app.env" ARI_PASSWORD)"
# Simulate logs with several kinds of sensitive output a container could produce.
cat > "$FAKE_DIR/logs" <<LOG
panel-1 | conectando em postgres://deskvoice_app:${app}@postgres:5432/deskvoice
panel-1 | sistema postgres://deskvoice_system:${sys}@postgres:5432/deskvoice
migrate-1 | dono postgres://deskvoice:${pg}@postgres:5432/deskvoice
voice-1 | ARI auth deskvoice:${ari} falhou; token interno ${token}
voice-1 | chave ${key} carregada
voice-1 | {"apiKey":"AIzaSyFAKE-chave-do-provedor-000","password":"senha-do-tronco-xyz"}
voice-1 | Authorization: Bearer abc.def.ghi-token-de-sessao
panel-1 | login de ana.exemplo@empresa.com.br; chamada de +5531999998888 para 3133334444
asterisk-1 | linha inofensiva que precisa continuar legível 2026-11-10 22:00:01
LOG
bash "$KIT/diagnose.sh" --out "$SANDBOX/diag.txt" >/dev/null 2>&1
equal "diagnostics exit with status 0" 0 "$?"
report="$(cat "$SANDBOX/diag.txt")"
for pair in "senha do dono do banco|$pg" "senha do papel da aplicação|$app" "senha do papel de sistema|$sys" "chave de segredos|$key" "token interno|$token" "senha da ARI|$ari" \
            "chave de IA em JSON|AIzaSyFAKE-chave-do-provedor-000" "senha de tronco em JSON|senha-do-tronco-xyz" "token de sessão|abc.def.ghi-token-de-sessao" \
            "e-mail completo|ana.exemplo@empresa.com.br" "telefone completo|+5531999998888" "telefone sem mais|3133334444"; do
  lacks "keep ${pair%%|*} out of the report" "$report" "${pair#*|}"
done
contains "preserve nonsecret values" "$report" "linha inofensiva que precisa continuar legível 2026-11-10 22:00:01"
contains "preserve email domains for context" "$report" "***@empresa.com.br"
equal "redact a complete email address" "de ***@empresa.com" "$(printf 'de ana@empresa.com\n' | mask_secrets)"
equal "mask an email address with a subdomain" "de ***@mail.empresa.com.br" "$(printf 'de ana.lima@mail.empresa.com.br\n' | mask_secrets)"
equal "redact a@b.com.br" "***@b.com.br" "$(printf 'a@b.com.br\n' | mask_secrets)"
equal "deixa intacto pacote@1.2.3" "> pacote@1.2.3 migrate" "$(printf '> pacote@1.2.3 migrate\n' | mask_secrets)"
equal "preserve a package name in pnpm output" "> @deskvoice/routines@0.0.0 migrate" "$(printf '> @deskvoice/routines@0.0.0 migrate\n' | mask_secrets)"
contains "list all three environment files" "$report" "--- migrate.env"
contains "show a nonsecret variable value" "$report" "PANEL_DOMAIN=voz.exemplo.com.br"
contains "show the secret variable name while hiding its value" "$report" "POSTGRES_PASSWORD=***"
contains "include the health of each component" "$report" "Phone line"
contains "include the port probe" "$report" "UDP listeners"
equal "only the owner can read the diagnostic file" 600 "$(mode_of "$SANDBOX/diag.txt")"

# A partial installation still produces a report identifying what is missing.
rm -f "$D/.env" "$D/app.env" "$D/migrate.env"
bash "$KIT/diagnose.sh" --out "$SANDBOX/diag2.txt" >/dev/null 2>&1
equal "diagnostics still run before installation" 0 "$?"
contains "report that the installation is down" "$(cat "$SANDBOX/diag2.txt")" "the installation did not start"
finish
