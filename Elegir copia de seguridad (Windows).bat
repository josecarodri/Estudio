@echo off
chcp 65001 >nul
title Estudio - Copia de seguridad
cd /d "%~dp0"
echo.
echo  Al acabar cada grabación, el estudio puede copiarla solo a otra carpeta.
echo  Lo ideal es otro disco (uno externo, por ejemplo). Un episodio ocupa unos 10 GB.
echo.
echo  Se abre una ventana para elegir la carpeta. Si cancelas, se quita la copia automática.
echo.
set "CARPETA="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Carpeta para la copia de seguridad'; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}"`) do set "CARPETA=%%I"
if exist .env (findstr /v /b "COPIA_DIR=" .env > .env.tmp) else (type nul > .env.tmp)
if defined CARPETA >>.env.tmp echo COPIA_DIR=%CARPETA%
move /y .env.tmp .env >nul
echo.
if defined CARPETA (echo  Listo: las grabaciones se copiarán a "%CARPETA%") else (echo  Sin copia automática.)
echo  Si el estudio está abierto, ciérralo y vuelve a abrirlo.
echo.
pause
