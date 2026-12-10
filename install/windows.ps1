# Install ARCANEX Voice on Windows 10 (version 2004 or later) or Windows 11. No domain, server or Docker Desktop needed.
#
#   powershell -ExecutionPolicy Bypass -File install\windows.ps1              install, or start it again
#   powershell -ExecutionPolicy Bypass -File install\windows.ps1 -Uninstall   remove it, including its data
#
# It uses WSL2, the Linux that Microsoft ships with Windows, and runs the same installer a Linux server
# uses. ARCANEX Voice and ARCANEX CRM share one WSL distribution, separate from any other you have.
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'

$name = 'ARCANEX Voice'; $distro = 'arcanex'; $folder = 'arcanex-voice'
$repo = if ($env:ARCANEX_REPO) { $env:ARCANEX_REPO } else { 'https://github.com/s-actom/arcanex-voice.git' }
$installer = 'install/install.sh'; $port = 3080; $hostName = 'localhost'; $memory = 2; $disk = 20
$task = "$name (start with Windows)"
$shortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) "$name.url"

function Say($text) { Write-Host ''; Write-Host $text -ForegroundColor Cyan }
function Stop-Here($text) { Write-Host ''; Write-Host $text -ForegroundColor Red; exit 1 }
# Windows PowerShell 5.1 turns any stderr line of a native program into an error; judge by exit code only.
function Invoke-Wsl { $ErrorActionPreference = 'Continue'; & wsl.exe @args; $script:wslExit = $LASTEXITCODE }
function Get-Distros { $ErrorActionPreference = 'Continue'; @(& wsl.exe --list --quiet 2>$null) | ForEach-Object { "$_".Trim([char]0, ' ', "`r") } | Where-Object { $_ } }
function Test-Admin { ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }

if ([Environment]::OSVersion.Version.Build -lt 19041) { Stop-Here "$name needs Windows 10 version 2004 or later, or Windows 11." }

# Written before the Linux environment is created, so an interrupted creation can be recognized and resumed.
$creating = Join-Path $env:LOCALAPPDATA 'arcanex\creating-environment'
$exists = (Get-Distros) -contains $distro
if ($exists) {
  Invoke-Wsl -d $distro -u root --cd / --exec test -f /etc/arcanex-environment
  if ($wslExit -eq 1 -and (Test-Path $creating)) {
    Invoke-Wsl -d $distro -u root --cd / --exec touch /etc/arcanex-environment
    if ($wslExit -eq 0) { Remove-Item $creating -ErrorAction SilentlyContinue }
  }
  if ($wslExit -gt 1 -or $wslExit -lt 0) { Stop-Here 'The Linux environment did not start. Restart the computer and run the same command again. If the message above mentions virtualization, turn it on in the BIOS/UEFI settings.' }
  if ($wslExit -ne 0) { Stop-Here "This computer already has a WSL distribution called '$distro' that this installer did not create. Nothing was changed." }
}

if ($Uninstall) {
  if (-not $exists) { Stop-Here "$name is not installed on this computer." }
  Invoke-Wsl -d $distro -u root --cd / --exec test -d /root/$folder
  if ($wslExit -ne 0) { Stop-Here "$name is not installed on this computer." }
  if ((Read-Host "This deletes $name and all its data from this computer. Type DELETE to continue") -cne 'DELETE') { Stop-Here 'Nothing was removed.' }
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  # Remove only this product's containers, data and scheduled jobs. Nothing is deleted unless Docker answers.
  $steps = @'
set -euo pipefail
if command -v docker >/dev/null; then
  n=0; until docker info >/dev/null 2>&1; do n=$((n+1)); [ $n -lt 30 ] || { echo "Docker did not start." >&2; exit 1; }; sleep 2; done
fi
# Scheduled jobs go first: they act on the containers while these are being removed.
for f in /etc/systemd/system/*.service; do
  if grep -qs "/root/FOLDER/" "$f"; then u=$(basename "$f" .service); systemctl disable --now "$u.timer" "$u.service" >/dev/null 2>&1 || true; rm -f "/etc/systemd/system/$u.timer" "$f"; fi
done
if command -v crontab >/dev/null; then jobs=$(crontab -l 2>/dev/null | grep -vE "/root/FOLDER([/: ]|$)" || true); printf '%s\n' "$jobs" | crontab -; fi
if command -v docker >/dev/null; then
  ids=$(docker ps -aq --filter label=com.docker.compose.project); projects=""
  if [ -n "$ids" ]; then
    all=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}/' $ids)
    projects=$(printf '%s\n' "$all" | awk 'index($2, "/root/FOLDER/") == 1 { print $1 }' | sort -u)
  fi
  for p in $projects; do docker compose -p "$p" down --volumes --remove-orphans; done
fi
rm -rf /root/FOLDER /etc/FOLDER-installed /etc/FOLDER-port
exit 0 # PowerShell ends the piped text with a carriage return; this comment absorbs it
'@ -replace 'FOLDER', $folder -replace "`r", ''
  $steps | & wsl.exe -d $distro -u root --cd / --exec bash
  if ($LASTEXITCODE -ne 0) { Stop-Here "$name could not be removed. Read the message above and run the same command again." }
  # Delete the whole Linux environment only on a clear answer that neither product is left in it.
  $left = "$(Invoke-Wsl -d $distro -u root --cd / --exec bash -c '[ -d /root/arcanex-voice ] || [ -d /root/arcanex-crm ] || echo EMPTY')".Trim()
  if ($left -ceq 'EMPTY') {
    Invoke-Wsl --unregister $distro
    if ($wslExit -ne 0) { Stop-Here 'Windows could not remove the Linux environment. Restart the computer and run the same command again.' }
  }
  Remove-Item $shortcut -ErrorAction SilentlyContinue
  Say "$name was removed."
  exit 0
}

$installed = $false; $started = $false; $neededGb = $memory + 4
if ($exists) {
  Invoke-Wsl -d $distro -u root --cd / --exec test -f /etc/$folder-installed
  $installed = $wslExit -eq 0
  Invoke-Wsl -d $distro -u root --cd / --exec test -d /root/$folder
  $started = $wslExit -eq 0  # resuming: the first run already checked, and has used part of the disk since
  $neededGb = 12  # both products share the half of the memory that Windows gives to Linux
  Invoke-Wsl -d $distro -u root --cd / --exec bash -c "ls -d /etc/arcanex-*-installed 2>/dev/null | grep -qv $folder"
  if ($wslExit -ne 0) { $neededGb = $memory + 4 }
}
if (-not $installed -and -not $started) {
  $gb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
  if ($gb -lt $neededGb) { Stop-Here "$name needs a computer with at least $neededGb GB of memory here. This one has $gb GB." }
  $need = [math]::Floor($disk * 5 / 8)
  $free = [math]::Floor((Get-PSDrive $env:SystemDrive.TrimEnd(':')).Free / 1GB)
  if ($free -lt $need) { Stop-Here "$name needs $need GB of free disk space. This computer has $free GB free." }
}
if (-not $exists) {
  Invoke-Wsl --version | Out-Null
  if ($wslExit -ne 0) {
    Say '1 of 3 - Turning on WSL2, the Linux included with Windows'
    if (-not (Test-Admin)) { Stop-Here 'This step needs administrator rights, once. Right-click the Start button, choose Terminal (Admin) and run the same command there.' }
    Invoke-Wsl --install --no-distribution
    Stop-Here 'Restart the computer and run the same command again to continue. Only this first step needs a restart.'
  }
  Say '2 of 3 - Creating the Linux environment (a few minutes)'
  New-Item -ItemType File -Force -Path $creating | Out-Null
  Invoke-Wsl --install --distribution Ubuntu-24.04 --name $distro --no-launch
  if ($wslExit -ne 0 -or (Get-Distros) -notcontains $distro) {
    Stop-Here 'Windows could not create the Linux environment. Run "wsl --update", restart the computer and try again. If the message above mentions virtualization, turn it on in the BIOS/UEFI settings.'
  }
  Invoke-Wsl -d $distro -u root --cd / --exec touch /etc/arcanex-environment
  if ($wslExit -ne 0) { Stop-Here 'The Linux environment did not start. Restart the computer and try again. If the message above mentions virtualization, turn it on in the BIOS/UEFI settings.' }
  Remove-Item $creating -ErrorAction SilentlyContinue
}

# The marker is written only after the Linux installer succeeds, so running this again resumes there.
if (-not $installed) {
  Say "3 of 3 - Installing $name"
  Write-Host 'When it asks for a dashboard domain, press Enter: you do not need one on your own computer.'
  if ($env:ARCANEX_REPO) { Write-Host "Using the source code from $repo" }
  # A second run keeps the port chosen by the first: its own services may already be using it.
  $saved = "$(Invoke-Wsl -d $distro -u root --cd / --exec bash -c "cat /etc/$folder-port 2>/dev/null")".Trim()
  if ($saved) { $port = [int]$saved }
  else { while (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { $port++ } }
  $steps = "set -e; cd /root; echo $port > /etc/$folder-port; [ -d $folder ] || git clone --quiet $repo $folder; cd $folder; DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PORT=$port bash $installer; touch /etc/$folder-installed"
  Invoke-Wsl -d $distro -u root --cd / --exec bash -lc $steps
  if ($wslExit -ne 0) { Stop-Here 'The installation stopped. Read the message above and run the same command to continue.' }
}
$port = "$(Invoke-Wsl -d $distro -u root --cd / --exec cat /etc/$folder-port)".Trim()
$url = "http://${hostName}:$port"

# Windows stops an idle WSL distribution, services included. A hidden task keeps it running from sign-in.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless wsl.exe -d $distro -u root --exec sleep infinity"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
try {
  Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -User $user -Force | Out-Null
  Start-ScheduledTask -TaskName $task
} catch {
  # A company policy can forbid scheduled tasks. The product still works until Windows restarts.
  Write-Host "Windows did not allow $name to start by itself. After a restart, run the same command again." -ForegroundColor Yellow
  Start-Process wsl.exe -WindowStyle Hidden -ArgumentList "-d $distro -u root --exec sleep infinity"
}

$ready = $false
foreach ($try in 1..90) {
  # Browsers resolve *.localhost by themselves; Windows does not, so point curl at this computer.
  & curl.exe -fs -m 5 -o NUL --resolve "${hostName}:${port}:127.0.0.1" $url
  if ($LASTEXITCODE -eq 0) { $ready = $true; break }
  Start-Sleep 2
}
if (-not $ready) { Stop-Here "$name is installed but did not answer at $url. Wait a minute and open that address." }
Set-Content -Path $shortcut -Encoding ASCII -Value "[InternetShortcut]`r`nURL=$url"
Say "$name is ready: $url"
Write-Host 'It starts when you sign in to Windows. There is a shortcut on the Desktop.'
if (-not $env:ARCANEX_NO_OPEN) { Start-Process $url }
