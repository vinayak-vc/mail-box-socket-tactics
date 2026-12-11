@echo off
cd /d "%~dp0\.."
echo ===================================================================
echo   MailSocketTactics Control Center - Real-Time AI Team Dashboard
echo ===================================================================
echo The broker prefers http://127.0.0.1:8766/ (dashboard) and ws://127.0.0.1:8765/ (agents).
echo If one of those ports is busy it uses the next free port; the real addresses are printed below.
echo.

rem Open the dashboard on the port the broker really got: wait (up to 30 s) for its runtime file, then start the browser.
start "" /b node -e "const P=require('./src/config/Ports');const t=Date.now();const w=()=>{const r=P.readRuntime();if(r){require('child_process').exec('start \"\" http://127.0.0.1:'+r.httpPort+'/');console.log('Dashboard: http://127.0.0.1:'+r.httpPort+'/  (agents: ws://127.0.0.1:'+r.wsPort+')');}else if(Date.now()-t<30000)setTimeout(w,500);};w();"
node src\service\ServiceRunner.js --broker
pause
