# Runs inside the sandbox as System. Installs prerequisites listed in C:\sbx\work\_install\<Id>.req.json.
# Item kinds:
#   dotnet-zip : extract into C:\Program Files\dotnet (fast; avoids the ~120s-per-MSI stall in Windows Sandbox)
#   exe        : run installer with 'args' (e.g. vc_redist /install /quiet /norestart)
#   msi        : msiexec /i <file> /quiet /norestart
#   zip        : extract to 'dest'
#   copy       : copy 'file' into 'dest' folder (e.g. app-local DLLs)
#   webview2-register : register the guest's built-in WebView2 runtime files (no download)
param([Parameter(Mandatory)][string]$Id)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$dir = 'C:\sbx\work\_install'
$req = Get-Content (Join-Path $dir "$Id.req.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$log = New-Object System.Collections.ArrayList

function Expand-ZipOverwrite([string]$Zip, [string]$Dest) {
    $a = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        foreach ($e in $a.Entries) {
            $t = Join-Path $Dest $e.FullName
            if ($e.FullName.EndsWith('/')) { New-Item $t -ItemType Directory -Force | Out-Null; continue }
            New-Item (Split-Path $t) -ItemType Directory -Force | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $t, $true)
        }
    } finally { $a.Dispose() }
}

foreach ($item in $req.items) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $entry = [ordered]@{ name = $item.name; kind = $item.kind; ok = $true; exitCode = $null; seconds = 0; message = $null }
    try {
        switch ($item.kind) {
            'dotnet-zip' {
                Expand-ZipOverwrite $item.file 'C:\Program Files\dotnet'
                $mp = [Environment]::GetEnvironmentVariable('Path', 'Machine')
                if ($mp -notlike '*C:\Program Files\dotnet*') { [Environment]::SetEnvironmentVariable('Path', "$mp;C:\Program Files\dotnet", 'Machine') }
                $entry.message = 'shared: ' + ((Get-ChildItem 'C:\Program Files\dotnet\shared' -Directory | ForEach-Object { "$($_.Name)=" + ((Get-ChildItem $_.FullName).Name -join '/') }) -join ', ')
            }
            'exe' {
                $p = Start-Process $item.file -ArgumentList $item.args -Wait -PassThru
                $entry.exitCode = $p.ExitCode
                $entry.ok = $p.ExitCode -in 0, 3010, 1638   # 3010 = reboot required, 1638 = newer version already installed
            }
            'msi' {
                $logFile = Join-Path $dir "$($item.name)-msi.log"
                $p = Start-Process msiexec.exe -ArgumentList '/i', "`"$($item.file)`"", '/quiet', '/norestart', '/l*v', "`"$logFile`"" -Wait -PassThru
                $entry.exitCode = $p.ExitCode
                $entry.ok = $p.ExitCode -in 0, 3010
            }
            'zip' { Expand-ZipOverwrite $item.file $item.dest; $entry.message = "extracted to $($item.dest)" }
            'copy' { New-Item $item.dest -ItemType Directory -Force | Out-Null; Copy-Item $item.file $item.dest -Force; $entry.message = "copied to $($item.dest)" }
            'webview2-register' {
                $root = 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application'
                $ver = (Get-ChildItem $root -Directory -ErrorAction Stop | Where-Object Name -match '^\d' | Sort-Object { [version]$_.Name } | Select-Object -Last 1).Name
                if (-not $ver) { throw "no WebView2 runtime files under $root" }
                $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
                $clients = "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid"
                $state = "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\ClientState\$guid"
                foreach ($k in $clients, $state) { New-Item -Path $k -Force | Out-Null; Set-ItemProperty -Path $k -Name pv -Value $ver }
                Set-ItemProperty -Path $clients -Name name -Value 'Microsoft Edge WebView2 Runtime'
                Set-ItemProperty -Path $clients -Name location -Value $root
                Set-ItemProperty -Path $state -Name EBWebView -Value "$root\$ver"
                $entry.message = "registered WebView2 runtime $ver"
            }
            default { throw "unknown kind '$($item.kind)'" }
        }
    }
    catch { $entry.ok = $false; $entry.message = "$_" }
    $entry.seconds = [int]$sw.Elapsed.TotalSeconds
    [void]$log.Add($entry)
}
[ordered]@{ id = $Id; items = $log; ok = -not ($log | Where-Object { -not $_.ok }) } |
    ConvertTo-Json -Depth 4 | Out-File (Join-Path $dir "$Id.json") -Encoding utf8
