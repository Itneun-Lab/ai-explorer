# Runs INSIDE the base VM via PowerShell Direct (as admin, elevated). Bakes the settings an unattended
# UI-test guest needs. Idempotent. Guest scripts must already be copied to C:\sbx\tools.
param([string]$User = 'admin', [string]$Password = 'admin')
$ErrorActionPreference = 'Stop'
Set-ExecutionPolicy Bypass -Scope LocalMachine -Force   # PowerShell Direct sessions run guest .ps1 files

function Set-Reg($Path, $Name, $Value, $Type = 'DWord') {
    if (-not (Test-Path $Path)) { New-Item $Path -Force | Out-Null }
    New-ItemProperty -Path $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
}

# 1. Autologon, so the console desktop session exists after every boot without anyone signing in.
$wl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-Reg $wl AutoAdminLogon '1' String
Set-Reg $wl DefaultUserName $User String
Set-Reg $wl DefaultPassword $Password String
Set-Reg $wl DefaultDomainName $env:COMPUTERNAME String
Set-Reg 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device' DevicePasswordLessBuildVersion 0

# 2. Never lock, blank, sleep or ask for a password on wake.
powercfg /change monitor-timeout-ac 0; powercfg /change monitor-timeout-dc 0
powercfg /change standby-timeout-ac 0; powercfg /change standby-timeout-dc 0
powercfg /hibernate off
powercfg /setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0; powercfg /setdcvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0
powercfg /setactive SCHEME_CURRENT
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization' NoLockScreen 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Control Panel\Desktop' ScreenSaveActive '0' String
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System' DisableLockScreenAppNotifications 1
Set-Reg 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' InactivityTimeoutSecs 0

# 3. No automatic updates or update reboots (the base must stay as built).
$au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
Set-Reg $au NoAutoUpdate 1
Set-Reg $au NoAutoRebootWithLoggedOnUsers 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate' SetDisableUXWUAccess 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DeliveryOptimization' DODownloadMode 0

# 4. UAC stays on, but elevation is granted without a prompt, so installers never park on the secure desktop
#    where nothing can drive them. NOTE: the agent runs elevated (logon task, RunLevel Highest), so apps it
#    launches run at HIGH integrity too (measured: Calc 0x3000, explorer 0x2000). Launching at medium is a TODO.
$sys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
Set-Reg $sys ConsentPromptBehaviorAdmin 0
Set-Reg $sys PromptOnSecureDesktop 0

# 5. Quiet first-logon nags and toasts that would cover the app under test.
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' DisableWindowsConsumerFeatures 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' DisableSoftLanding 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' DisablePrivacyExperience 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System' EnableFirstLogonAnimation 0
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Explorer' DisableNotificationCenter 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows Defender Security Center\Notifications' DisableEnhancedNotifications 1

# Solid desktop instead of a photo wallpaper: screenshots shrink from ~6MB to well under 1MB and are easier to read.
# (PowerShell Direct runs as the same user, so HKCU here is the autologon user's hive.)
Set-Reg 'HKCU:\Control Panel\Desktop' Wallpaper '' String
Set-Reg 'HKCU:\Control Panel\Colors' Background '0 99 177' String
Set-Reg 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Wallpapers' BackgroundType 1

# 6. Folders + resident agent. A logon task (interactive, highest privileges) starts it in the console
#    session; PowerShell Direct itself runs in a non-interactive logon and cannot touch the desktop.
foreach ($d in 'C:\sbx\inbox', 'C:\sbx\work\steps', 'C:\sbx\work\_exec', 'C:\sbx\work\results', 'C:\sbx\work\scenarios', 'C:\sbx\app', 'C:\sbx\cache') {
    New-Item $d -ItemType Directory -Force | Out-Null
}
$psArgs = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\sbx\tools\agent.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $psArgs
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:COMPUTERNAME\$User"
$principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$User" -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName 'sbx-agent' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

# One-shot desktop-session runner, used like 'wsb exec -r ExistingLogin': the host writes C:\sbx\work\_exec\<id>.ps1,
# points C:\sbx\work\_exec\next.txt at it and runs this task.
$runArgs = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& C:\sbx\tools\invoke.ps1 -Id (Get-Content C:\sbx\work\_exec\next.txt -Raw).Trim()"'
$a2 = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $runArgs
$s2 = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromHours(2)) -MultipleInstances Queue -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'sbx-desktop-exec' -Action $a2 -Principal $principal -Settings $s2 -Force | Out-Null

'baked'
