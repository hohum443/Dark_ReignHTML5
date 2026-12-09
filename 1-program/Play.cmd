@echo off
rem Start Dark Reign. Uses PowerShell, which Windows already has. play.pyw does the same with Python.
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0play.ps1" %*
