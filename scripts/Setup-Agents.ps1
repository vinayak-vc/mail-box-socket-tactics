# MailSocket: connect every installed AI agent app (Claude Desktop, Codex, Antigravity, Claude Code).
# Run from PowerShell:   powershell -ExecutionPolicy Bypass -File scripts\Setup-Agents.ps1
# (Double-clicking scripts\Setup-Agents.bat does the same without any policy setting.)
# Safe to run again: it only adds or fixes the MailSocket entry; a backup copy of each file is made first.

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js 18 or newer is required but was not found.'
    Write-Host 'Install it from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS), then run this again.'
    exit 1
}

node scripts\setup.js
if ($LASTEXITCODE -ne 0) { Write-Host 'Setup failed, see the message above.'; exit 1 }

Write-Host ''
node scripts\setup-agents.js --auto
$code = $LASTEXITCODE
Write-Host ''
Write-Host 'When it says "Done", quit and reopen the agent apps so they load MailSocket.'
exit $code
