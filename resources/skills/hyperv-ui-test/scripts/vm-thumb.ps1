# Saves the VM console image (what vmconnect would show) to a PNG, from the host, without connecting.
param([Parameter(Mandatory)][string]$VMName, [Parameter(Mandatory)][string]$OutFile, [int]$Width = 1280, [int]$Height = 720)
Add-Type -AssemblyName System.Drawing
$ns = 'root\virtualization\v2'
$vm = Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "ElementName='$VMName'"
$svc = Get-CimInstance -Namespace $ns -ClassName Msvm_VirtualSystemManagementService
$vssd = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData | Where-Object VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized'
$r = Invoke-CimMethod -InputObject $svc -MethodName GetVirtualSystemThumbnailImage -Arguments @{ TargetSystem = $vssd; WidthPixels = [uint16]$Width; HeightPixels = [uint16]$Height }
if (-not $r.ImageData) { throw "no image (rc=$($r.ReturnValue))" }
# ImageData is RGB565
$bmp = New-Object System.Drawing.Bitmap($Width, $Height, [System.Drawing.Imaging.PixelFormat]::Format16bppRgb565)
$rect = New-Object System.Drawing.Rectangle(0, 0, $Width, $Height)
$bd = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::WriteOnly, $bmp.PixelFormat)
$data = [byte[]]$r.ImageData
$rowBytes = $Width * 2
for ($y = 0; $y -lt $Height -and (($y + 1) * $rowBytes) -le $data.Length; $y++) {
    [System.Runtime.InteropServices.Marshal]::Copy($data, $y * $rowBytes, [IntPtr]($bd.Scan0.ToInt64() + $y * $bd.Stride), $rowBytes)
}
$bmp.UnlockBits($bd)
$bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$OutFile
