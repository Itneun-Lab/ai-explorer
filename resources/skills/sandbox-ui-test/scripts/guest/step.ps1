# One-shot step runner (fallback when the resident agent isn't alive). Runs in the user's desktop session.
param([Parameter(Mandatory)][string]$StepId)
$env:SBX_OUT = 'C:\sbx\work\steps'
Import-Module C:\sbx\tools\UiDriver.psm1 -DisableNameChecking -Force
$ErrorActionPreference = 'Stop'
. C:\sbx\tools\step-core.ps1
Invoke-SbxStep $StepId
