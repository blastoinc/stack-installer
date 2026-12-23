@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Blasto Stack.exe" "%~dp0..\app.asar\bin\blasto-stack.js" %*
