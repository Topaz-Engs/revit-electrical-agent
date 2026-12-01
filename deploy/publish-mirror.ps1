# Saher's PC only: copies GitHub main into the mirror on Q: that employee PCs update from (deploy\update-employee.ps1).
# The repo is private: employees never talk to GitHub; this PC fetches with the saher-topaz account.
# First run (creates the mirror, makes it read-only for everyone else, registers a task every 15 minutes):
#   powershell -ExecutionPolicy Bypass -File deploy\publish-mirror.ps1 -Register
param(
    [switch]$Register,
    [string]$Mirror = 'Q:\CLAUDE AUTODESK\revit\revit-electrical-agent.git',
    [string]$GitHub = 'https://github.com/Topaz-Engs/revit-electrical-agent.git',
    [string]$Account = 'saher-topaz'
)
$ErrorActionPreference = 'Stop'
$state = Join-Path $env:LOCALAPPDATA 'TopazClaude'
New-Item -ItemType Directory -Force $state | Out-Null
function Log($m) { Write-Host $m; Add-Content -Path (Join-Path $state 'publish-mirror.log') -Encoding UTF8 -Value ("{0:yyyy-MM-dd HH:mm}  $m" -f (Get-Date)) }

$src = $Mirror -replace '\\', '/'
if (@(git config --global --get-all safe.directory) -notcontains $src) { git config --global --add safe.directory $src }
if (-not (Test-Path $Mirror)) {
    git init --quiet --bare --initial-branch=main $Mirror
    if ($LASTEXITCODE -ne 0) { Log "git init $Mirror FAILED"; exit 1 }
    # Every user may modify files on the share, and every employee PC builds and runs what is in here:
    # only this user (plus SYSTEM and Administrators) may write; Users only read.
    icacls $Mirror /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if ($LASTEXITCODE -ne 0) { Log "Locking $Mirror FAILED: others could write to it. Fix its permissions before any employee updates."; exit 1 }
    Log "Created $Mirror (read-only except for $env:USERNAME)"
}

# Credentials only on the command line: nothing secret, and nothing that runs, is stored in the mirror on the share.
$helper = '!f(){ echo username=' + $Account + '; echo password=$(gh auth token --user ' + $Account + '); }; f'
$ErrorActionPreference = 'Continue'   # git writes progress to stderr; Windows PowerShell would throw on it
$out = git -c credential.helper= -c "credential.helper=$helper" -C $Mirror fetch --quiet $GitHub '+refs/heads/main:refs/heads/main' 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.TargetObject } else { $_ } } | Out-String
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0) { Log "Fetch from $GitHub FAILED (exit $code): $($out.Trim())"; exit 1 }
$head = git -C $Mirror rev-parse main
$last = Join-Path $state 'mirror-main.txt'
if (-not (Test-Path $last) -or (Get-Content $last -Raw).Trim() -ne $head) {
    Set-Content -Path $last -Value $head
    Log "Mirror main is now $($head.Substring(0, 8)): $(git -C $Mirror log -1 --format=%s main)"
}

if ($Register) {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    $t1 = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $t2 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
    Register-ScheduledTask -TaskName 'Topaz Revit agent mirror' -Action $action -Trigger $t1, $t2 -Force | Out-Null
    Log 'Registered the task "Topaz Revit agent mirror" (every 15 minutes).'
}
