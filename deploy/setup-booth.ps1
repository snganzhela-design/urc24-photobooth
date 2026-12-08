# SSH-доступ для удалённой настройки ноутбука фотозоны URC24. Запускать от администратора.
$ErrorActionPreference = 'Stop'
$cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*'
if ($cap.State -ne 'Installed') {
  Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' | Out-Null
}
Start-Service sshd
Set-Service sshd -StartupType Automatic
if (-not (Get-NetFirewallRule -Name sshd -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name sshd -DisplayName 'OpenSSH SSH Server' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
}
$key = (Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/snganzhela-design/urc24-photobooth/main/deploy/booth-admin.pub').Content.Trim()
$f = 'C:\ProgramData\ssh\administrators_authorized_keys'
if (-not (Test-Path $f) -or -not (Select-String -Path $f -SimpleMatch $key -Quiet)) {
  Add-Content -Path $f -Value $key
}
icacls $f /inheritance:r /grant 'SYSTEM:(F)' 'BUILTIN\Administrators:(F)' | Out-Null
Write-Output ('READY ' + (whoami))