#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$shortcutPath = Join-Path $desktop 'DS Bot (Dev).lnk'
$launcher = (Join-Path $repo 'start.ps1').Replace("'", "''")
$command = "New-Item -ItemType Directory -Path '.ds-bot-local' -Force | Out-Null; Start-Transcript -Path ('.ds-bot-local/launcher-{0}.log' -f `$PID) | Out-Null; try { Import-Module (Join-Path `$PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop; & '$launcher' } finally { Stop-Transcript | Out-Null }"

# The shortcut follows the checkout; the official launcher builds that checkout on each start.
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$command`""
$shortcut.WorkingDirectory = $repo
$shortcut.IconLocation = "$(Join-Path $repo 'app/assets/icon.ico'),0"
$shortcut.Description = 'Build and open DS Bot from the current source checkout'
$shortcut.Save()
Write-Host $shortcutPath
