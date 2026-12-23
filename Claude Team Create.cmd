@echo off
title Claude Team Create
set "CT_HOME=%~dp0."
if exist "%~dp0team.mjs" goto unzipped
echo.
echo   This is still inside the zip file.
echo   Right-click the zip, choose Extract All, and open this file from the new folder.
echo.
pause
exit /b
:unzipped
where node >nul 2>nul && goto run
echo.
echo   Claude Team Create needs Node.js, which is free.
echo   Press any key to install it. Then open this file again.
echo.
pause >nul
winget install --id OpenJS.NodeJS.LTS -e
pause
exit /b
:run
powershell -NoProfile -Command "Start-Process node -WindowStyle Hidden -WorkingDirectory $env:CT_HOME -ArgumentList team.mjs,app"
