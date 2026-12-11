@echo off
rem ============================================================================
rem  release-upload.bat - publish finished installers to R2 (npm run release, per platform)
rem
rem  Usage:  release-upload.bat [installer-folder] ["release notes"] [--dry-run]
rem          installer-folder  default: dist-app   (searched recursively)
rem          notes             default: "New release"
rem
rem  Finds   *-win-x64-setup.exe  *-mac-arm64.dmg  *-mac-x64.dmg   and uploads each one it finds.
rem  The version comes from package.json: bump it (and get matching installers) BEFORE running.
rem  R2 settings are read from config\.env (R2_ENDPOINT, R2_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY),
rem  only into this window's environment; nothing is printed. Signing key: see gen-update-key / README.
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"

set "DIR=%~1"
if "%DIR%"=="" set "DIR=dist-app"
set "NOTES=%~2"
if "%NOTES%"=="" set "NOTES=New release"
set "EXTRA="
if /i "%~3"=="--dry-run" set "EXTRA=--dry-run"
if /i "%~2"=="--dry-run" ( set "EXTRA=--dry-run" & set "NOTES=New release" )

if not exist "%DIR%" ( echo Installer folder not found: %DIR% & exit /b 1 )
if not exist "config\.env" ( echo config\.env not found & exit /b 1 )

rem Load only the four R2 variables
for /f "usebackq tokens=1* delims==" %%A in ("config\.env") do (
  if /i "%%A"=="R2_ENDPOINT" set "R2_ENDPOINT=%%B"
  if /i "%%A"=="R2_BUCKET" set "R2_BUCKET=%%B"
  if /i "%%A"=="AWS_ACCESS_KEY_ID" set "AWS_ACCESS_KEY_ID=%%B"
  if /i "%%A"=="AWS_SECRET_ACCESS_KEY" set "AWS_SECRET_ACCESS_KEY=%%B"
)
if not defined R2_ENDPOINT ( echo R2_ENDPOINT missing in config\.env & exit /b 1 )
if not defined R2_BUCKET ( echo R2_BUCKET missing in config\.env & exit /b 1 )
if not defined AWS_ACCESS_KEY_ID ( echo AWS_ACCESS_KEY_ID missing in config\.env & exit /b 1 )
if not defined AWS_SECRET_ACCESS_KEY ( echo AWS_SECRET_ACCESS_KEY missing in config\.env & exit /b 1 )

set "FOUND=0"
set "FAILED=0"
call :upload windows "*-win-x64-setup.exe"
call :upload macos-arm64 "*-mac-arm64.dmg"
call :upload macos-x64 "*-mac-x64.dmg"

if "%FOUND%"=="0" ( echo No installers found under %DIR% & exit /b 1 )
if not "%FAILED%"=="0" ( echo. & echo Uploads failed: %FAILED% & exit /b 1 )
echo. & echo All done.
exit /b 0

:upload
set "PLAT=%~1"
set "FILE="
for /f "delims=" %%F in ('dir /b /s "%DIR%\%~2" 2^>nul') do set "FILE=%%F"
if not defined FILE ( echo [skip] %PLAT%: no %~2 under %DIR% & exit /b 0 )
set /a FOUND+=1
echo. & echo === %PLAT%: %FILE%
node scripts\release.js --channel prod --platform %PLAT% --installer "%FILE%" --notes "%NOTES%" %EXTRA%
if errorlevel 1 set /a FAILED+=1
exit /b 0
