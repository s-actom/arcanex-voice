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

if ($Uninstall) {
  if ((Get-Distros) -notcontains $distro) { Stop-Here "$name is not installed on this computer." }
  Invoke-Wsl -d $distro -u root --cd / --exec test -d /root/$folder
  if ($wslExit -ne 0) { Stop-Here "$name is not installed on this computer." }
  if ((Read-Host "This deletes $name and all its data from this computer. Type DELETE to continue") -cne 'DELETE') { Stop-Here 'Nothing was removed.' }
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  # Remove only this product's containers and data. The last one also removes the Linux environment.
  $steps = @'
set -e
for p in $(docker ps -aq --filter label=com.docker.compose.project | xargs -r docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}/' | grep " /root/FOLDER/" | cut -d" " -f1 | sort -u); do docker compose -p $p down --volumes --remove-orphans; done
rm -rf /root/FOLDER /etc/FOLDER-installed /etc/FOLDER-port
exit 0 # PowerShell ends the piped text with a carriage return; this comment absorbs it
'@ -replace 'FOLDER', $folder -replace "`r", ''
  $steps | & wsl.exe -d $distro -u root --cd / --exec bash
  if ($LASTEXITCODE -ne 0) { Stop-Here "$name could not be removed. Read the message above and run the same command again." }
  Invoke-Wsl -d $distro -u root --cd / --exec bash -c 'ls -d /root/arcanex-voice /root/arcanex-crm >/dev/null 2>&1'
  if ($wslExit -ne 0) {
    Invoke-Wsl --unregister $distro
    if ($wslExit -ne 0) { Stop-Here 'Windows could not remove the Linux environment. Restart the computer and run the same command again.' }
  }
  Remove-Item $shortcut -ErrorAction SilentlyContinue
  Say "$name was removed."
  exit 0
}

if ((Get-Distros) -notcontains $distro) {
  $gb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
  if ($gb -lt ($memory + 4)) { Stop-Here "$name needs a computer with at least $($memory + 4) GB of memory. This one has $gb GB." }
  $need = [math]::Floor($disk * 5 / 8)
  $free = [math]::Floor((Get-PSDrive $env:SystemDrive.TrimEnd(':')).Free / 1GB)
  if ($free -lt $need) { Stop-Here "$name needs $need GB of free disk space. This computer has $free GB free." }

  Invoke-Wsl --version | Out-Null
  if ($wslExit -ne 0) {
    Say '1 of 3 - Turning on WSL2, the Linux included with Windows'
    if (-not (Test-Admin)) { Stop-Here 'This step needs administrator rights, once. Right-click the Start button, choose Terminal (Admin) and run the same command there.' }
    Invoke-Wsl --install --no-distribution
    Stop-Here 'Restart the computer and run the same command again to continue. Only this first step needs a restart.'
  }
  Say '2 of 3 - Creating the Linux environment (a few minutes)'
  Invoke-Wsl --install --distribution Ubuntu-24.04 --name $distro --no-launch
  if ($wslExit -ne 0 -or (Get-Distros) -notcontains $distro) {
    Stop-Here 'Windows could not create the Linux environment. Run "wsl --update", restart the computer and try again. If the message above mentions virtualization, turn it on in the BIOS/UEFI settings.'
  }
}

# The marker is written only after the Linux installer succeeds, so running this again resumes there.
Invoke-Wsl -d $distro -u root --cd / --exec test -f /etc/$folder-installed
if ($wslExit -ne 0) {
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
