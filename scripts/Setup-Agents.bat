@echo off
rem MailSocket: connect every installed AI agent app (Claude Desktop, Codex, Antigravity, Claude Code)
rem Double-click this file. It is safe to run again: it only adds or fixes the MailSocket entry
rem (a backup copy of each config file is made first). Nothing else in your agent configs is touched.
setlocal
cd /d "%~dp0\.."
title MailSocket - connect agents

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 or newer is required but was not found.
  echo Install it from https://nodejs.org  ^(or run: winget install OpenJS.NodeJS.LTS^), then run this file again.
  echo.
  pause
  exit /b 1
)

node scripts\setup.js
if errorlevel 1 (
  echo.
  echo Setup failed, see the message above.
  pause
  exit /b 1
)

echo.
node scripts\setup-agents.js --auto
echo.
echo When it says "Done", quit and reopen the agent apps so they load MailSocket.
echo.
pause
