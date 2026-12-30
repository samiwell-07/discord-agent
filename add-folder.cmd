@echo off
rem Drag a folder onto this file, or run: .\add-folder.cmd C:\dev\my-app
call "%~dp0plugin\node_modules\.bin\tsx.cmd" "%~dp0plugin\src\add-folder.ts" %*
if errorlevel 1 pause
