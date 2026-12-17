param([Parameter(Mandatory=$true)][int]$BrowserPid, [switch]$ConfirmSave, [string]$Suggestion)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$process = New-Object System.Windows.Automation.PropertyCondition($element::ProcessIdProperty, $BrowserPid)
$windows = $element::RootElement.FindAll($scope::Children, $process)
if (!$windows.Count) { throw 'The disposable Chrome browser has no accessible window.' }
if ($Suggestion) {
    $rows = New-Object System.Windows.Automation.PropertyCondition($element::ClassNameProperty, 'PopupRowView')
    foreach ($window in $windows) {
        foreach ($row in $window.FindAll($scope::Descendants, $rows)) {
            if ($row.Current.IsOffscreen -or !$row.Current.Name.Contains($Suggestion)) { continue }
            # Chrome can expose a suggestion before it accepts selection of the row.
            Start-Sleep -Milliseconds 700
            if ($row.Current.IsOffscreen -or !$row.Current.Name.Contains($Suggestion)) { continue }
            $row.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            ConvertTo-Json -InputObject $true
            exit
        }
    }
    ConvertTo-Json -InputObject $false
    exit
}
$popup = New-Object System.Windows.Automation.PropertyCondition($element::ClassNameProperty, 'Chrome_WidgetWin_1')
$button = New-Object System.Windows.Automation.PropertyCondition($element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$prompts = @(
    foreach ($window in $windows) {
        foreach ($pane in $window.FindAll($scope::Subtree, $popup)) {
            if ($pane.Current.IsOffscreen) { continue }
            $title = $pane.Current.Name
            if ($title -notin @('Save password?', 'Update password?')) { continue }
            $buttons = $pane.FindAll($scope::Descendants, $button)
            $action = if ($title -eq 'Save password?') { 'Save' } else { 'Update password' }
            $match = $buttons | Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name -eq $action } | Select-Object -First 1
            if ($match) {
                if ($action -eq 'Save') { 'save' } else { 'update' }
                if ($ConfirmSave -and $action -eq 'Save') {
                    $match.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
                }
            }
        }
    }
)
ConvertTo-Json -Compress -InputObject $prompts
