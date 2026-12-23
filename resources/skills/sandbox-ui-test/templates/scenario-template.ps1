# Sandbox UI scenario — runs INSIDE Windows Sandbox via:  sbx run -Scenario <this file>
# UiDriver is already imported. The app's build folder is mounted at C:\sbx\app.
# Assert-* records results without throwing; an uncaught error ends the run with an 'error' screenshot.

$win = Start-App -Path 'C:\sbx\app\MyApp.exe' -WindowTitle 'My App'   # title: exact or substring
Save-Screenshot 'launched' -Window $win | Out-Null

# --- Pattern-based interaction (stable: no dependence on layout/DPI/focus) ---
Set-ElementText (Find-Element -Root $win -Id 'txtUser') 'tester' | Out-Null
Invoke-Element (Find-Element -Root $win -Id 'btnLogin') | Out-Null
Start-Sleep -Milliseconds 500

$status = Get-ElementText (Find-Element -Root $win -Id 'lblStatus')
Assert-Equal 'login shows welcome text' 'Welcome, tester' $status | Out-Null

# --- Real mouse/keyboard (when the behaviour under test is the input itself) ---
Set-Foreground $win
Click-Element (Find-Element -Root $win -Name 'Settings' -ControlType Button)
Send-Keys '^s'

# --- Dialogs are separate top-level windows ---
# $dlg = Wait-Window -Title 'Confirm' -TimeoutSec 5
# Invoke-Element (Find-Element -Root $dlg -Name 'OK') | Out-Null

Save-Screenshot 'final' -Window $win | Out-Null
