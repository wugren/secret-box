#requires -Version 5.1
[CmdletBinding()]
param([string] $SessionTokenFile, [switch] $Dev)

$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 decodes native stdout with the console code page; the CLIs emit UTF-8 JSON.
$previousOutputEncoding = [Console]::OutputEncoding

function Invoke-ZoneCommand {
    param(
        [string[]] $CommandArgs,
        [string] $Timeout,
        [switch] $AllowMissingApp
    )

    $globalArgs = $zoneArgs
    if ($Timeout) {
        $globalArgs += @('--timeout', $Timeout)
    }
    $previousEnvironment = @{}
    # Keep CLI progress on stderr and parse the JSON envelope from stdout.
    try {
        foreach ($name in $zoneEnvironment.Keys) {
            $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
            [Environment]::SetEnvironmentVariable($name, $zoneEnvironment[$name])
        }
        $ErrorActionPreference = 'Continue'
        $json = & $zoneCli @globalArgs @CommandArgs
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = 'Stop'
        foreach ($name in $previousEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name])
        }
    }
    $command = ($CommandArgs | Select-Object -First 2) -join ' '

    try {
        $result = ($json -join "`n") | ConvertFrom-Json
    } catch {
        throw "buckyos $command returned invalid JSON (exit $exitCode)."
    }
    if ($exitCode -eq 0 -and $result.ok -eq $true) {
        return $result.data
    }
    if ($AllowMissingApp -and $result.error.code -eq 'RESOURCE_NOT_FOUND' -and
        $result.error.message -cmatch '\bAPP_NOT_INSTALLED\b') {
        return $null
    }

    $message = "buckyos ${command}: $($result.error.code) $($result.error.message) (exit $exitCode)."
    $taskId = $result.error.details.task_id
    if ($taskId) {
        $message += " Task: $taskId."
    }
    if ($command -eq 'app install' -and $exitCode -eq 8) {
        $message += ' Check the task ID in the progress output and query its status before retrying.'
    }
    throw $message
}

function Assert-PlanApp {
    param($Plan)

    if ($Plan.app.did -cne $appDid -or $Plan.app.version -cne $appVersion) {
        throw "The install plan does not match $appDid version $appVersion."
    }
}

function Assert-InstallReady {
    param($Status)

    if ($Status.readiness.install -cne 'OFFLINE_READY') {
        $issues = @($Status.target_issues) + @($Status.config_issues) + @($Status.warnings)
        throw "The local package is not ready to install ('$($Status.readiness.install)'). $($issues -join ' ')"
    }
}

function Compare-PikgVersion {
    param([string] $Left, [string] $Right)

    $pattern = '^(?<core>[0-9]+\.[0-9]+\.[0-9]+)(?:-(?<pre>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$'
    $leftParts = [regex]::Match($Left, $pattern)
    $rightParts = [regex]::Match($Right, $pattern)
    if (-not $leftParts.Success -or -not $rightParts.Success) {
        throw "Cannot compare PIKG versions '$Left' and '$Right'. Use semantic versions."
    }

    foreach ($part in 'core', 'pre') {
        $leftValue = $leftParts.Groups[$part].Value
        $rightValue = $rightParts.Groups[$part].Value
        if ($leftValue -ceq $rightValue) {
            continue
        }
        if (-not $leftValue) { return 1 }
        if (-not $rightValue) { return -1 }

        $leftIds = $leftValue.Split('.')
        $rightIds = $rightValue.Split('.')
        for ($i = 0; $i -lt [Math]::Min($leftIds.Count, $rightIds.Count); $i++) {
            $a = $leftIds[$i]
            $b = $rightIds[$i]
            $leftNumeric = $a -cmatch '^[0-9]+$'
            $rightNumeric = $b -cmatch '^[0-9]+$'
            if ($leftNumeric -ne $rightNumeric) {
                if ($leftNumeric) { return -1 }
                return 1
            }
            if ($leftNumeric) {
                $a = $a -replace '^0+(?=[0-9])', ''
                $b = $b -replace '^0+(?=[0-9])', ''
                if ($a.Length -ne $b.Length) {
                    return $a.Length.CompareTo($b.Length)
                }
            }
            $order = [string]::CompareOrdinal($a, $b)
            if ($order -ne 0) { return $order }
        }
        if ($leftIds.Count -ne $rightIds.Count) {
            return $leftIds.Count.CompareTo($rightIds.Count)
        }
    }

    return 0
}

function Test-DeploymentDigest {
    param($Deployment)

    return ($Deployment.pikg_digest -replace '^sha256:', '') -ieq $packageDigest
}

function Invoke-ZoneLogin {
    param(
        [string] $Endpoint,
        [string] $Username
    )

    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCommand) {
        $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    $loginScript = Join-Path $PSScriptRoot 'scripts\zone-login.mjs'
    if (-not $nodeCommand -or -not (Test-Path -LiteralPath $loginScript -PathType Leaf)) {
        throw 'The local login helper is unavailable. Run npm ci in the repository first.'
    }
    $loginArgs = @($loginScript, '--endpoint', $Endpoint)
    if ($Username) { $loginArgs += @('--username', $Username) }
    $json = & $nodeCommand.Source @loginArgs
    $loginExit = $LASTEXITCODE
    try {
        $result = ($json -join "`n") | ConvertFrom-Json
    } catch {
        throw "Zone login returned invalid JSON (exit $loginExit)."
    }
    if ($loginExit -ne 0 -or $result.ok -ne $true -or -not $result.data.session_token) {
        $detail = if ($result.error) { "$($result.error.code) $($result.error.message)" } else { "exit $loginExit" }
        throw "Zone login failed: $detail"
    }
    return $result.data.session_token
}

$localGateway = 'http://127.0.0.1:3180'
$buckyOsRoot = if ($env:BUCKYOS_ROOT) { $env:BUCKYOS_ROOT } else { 'C:\buckyos' }
$zoneCli = Join-Path $buckyOsRoot 'bin\buckyos.cmd'
# Keep the local target independent of CLI profiles and ambient session overrides.
$configRoot = Join-Path ([IO.Path]::GetTempPath()) ("secret-box-cli-{0}" -f [Guid]::NewGuid().ToString('N'))
$zoneArgs = @('--config-dir', $configRoot, '--non-interactive', '--yes', '--output', 'json')
$zoneEnvironment = @{
    BUCKYOS_ROOT = $buckyOsRoot
    BUCKYOS_TOOL_CONFIG_DIR = $null
    BUCKYOS_TOOL_PROFILE = $null
    BUCKYOS_TOOL_ZONE = $null
    BUCKYOS_TOOL_ENDPOINT = $null
    BUCKYOS_TOOL_IDENTITY = $null
    BUCKYOS_APPCLIENT_SESSION_TOKEN = $null
}
$planPath = $null
$snapshotPath = $null
$loginTokenPath = $null
$lock = $null
$lockHeld = $false
$locationPushed = $false
$exitCode = 0

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    if ($SessionTokenFile) {
        $sessionFile = Get-Item -LiteralPath $SessionTokenFile
        if ($sessionFile.PSIsContainer) { throw '-SessionTokenFile must point to a file.' }
    }
    if (-not (Test-Path -LiteralPath $zoneCli -PathType Leaf)) {
        throw "Local BuckyOS CLI not found at $zoneCli."
    }
    $nodeIdentityPath = Join-Path $buckyOsRoot 'etc\node_identity.json'
    $npm = (Get-Command npm.cmd -CommandType Application | Select-Object -First 1).Source
    Push-Location -LiteralPath $PSScriptRoot
    $locationPushed = $true
    $packCli = Join-Path $PSScriptRoot 'node_modules\.bin\buckyos.cmd'
    if (-not (Test-Path -LiteralPath $packCli -PathType Leaf)) {
        throw 'The project BuckyOS CLI is missing. Run npm ci in the repository first.'
    }

    $metaDir = Join-Path $PSScriptRoot 'dapp_meta'
    $app = Get-Content -LiteralPath (Join-Path $metaDir 'app.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $package = Get-Content -LiteralPath (Join-Path $metaDir 'pikg.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $appDid = $app.did
    $appVersion = $app.version
    if (-not $appDid -or -not $app.name -or -not $appVersion -or
        $package.pikg_file -cne "$($app.name)-$appVersion.pikg" -or -not $package.output_dir) {
        throw 'Check the App DID, name, version, PIKG filename and output directory in dapp_meta.'
    }
    $lock = [Threading.Mutex]::new($false, 'Local\BuckyOS.SecretBox.Install')
    try {
        $lockHeld = $lock.WaitOne(0)
    } catch [Threading.AbandonedMutexException] {
        $lockHeld = $true
    }
    if (-not $lockHeld) {
        throw 'Another Secret Box build and install is running in this Windows session.'
    }

    try {
        $node = Get-Content -LiteralPath $nodeIdentityPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        throw "Cannot read local node_identity.json at $nodeIdentityPath."
    }
    $nodeOwner = if ($null -eq $node.owner_did) { $node.zone_did } else { $node.owner_did }

    if (-not $SessionTokenFile) {
        $interactive = $false
        try {
            $interactive = [Environment]::UserInteractive -and
                -not [Console]::IsInputRedirected -and
                -not [Console]::IsOutputRedirected
        } catch {
            $interactive = $false
        }
        if ($interactive) {
            $ownerName = if ($nodeOwner -cmatch '^did:bns:([^.]+)$') { $Matches[1] } else { '' }
            $loginToken = Invoke-ZoneLogin -Endpoint $localGateway -Username $ownerName
            $loginTokenPath = Join-Path ([IO.Path]::GetTempPath()) ("secret-box-session-{0}.txt" -f [Guid]::NewGuid().ToString('N'))
            [IO.File]::WriteAllText($loginTokenPath, $loginToken)
            $sessionFile = Get-Item -LiteralPath $loginTokenPath
        }
    }

    if ($Dev) {
        # pack_dev reads the node identity afresh and writes only the public channel fields.
        & $npm run pack_dev
        if ($LASTEXITCODE -ne 0) { throw "npm run pack_dev failed (exit $LASTEXITCODE)." }
        $channel = Get-Content -LiteralPath 'channels\dev.json' -Raw -Encoding UTF8 | ConvertFrom-Json
        $expectedZone = $channel.zone
        $appDid = "did:bns:$($app.name).$($channel.owner.Substring('did:bns:'.Length))"
        $outputDir = Join-Path $PSScriptRoot 'dist\dev'
    } else {
        $expectedZone = $app.owner
        $outputDir = [IO.Path]::GetFullPath((Join-Path $metaDir $package.output_dir))
    }
    if ($SessionTokenFile -or $loginTokenPath) {
        $zoneArgs += @('--zone', $expectedZone, '--endpoint', $localGateway, '--session-token-file', $sessionFile.FullName)
    }
    if ($node.zone_did -cne $expectedZone -or ($Dev -and $nodeOwner -cne $channel.owner)) {
        throw "Local node does not match the expected Zone $expectedZone and owner."
    }
    $packagePath = Join-Path $outputDir $package.pikg_file
    $identity = Invoke-ZoneCommand -CommandArgs @('auth', 'whoami')
    if ($identity.zone -cne $expectedZone) {
        throw "Expected local Zone $expectedZone, got '$($identity.zone)'."
    }
    if ($Dev) {
        if ($identity.authentication -cne 'session-token-file' -or $identity.principal_kind -cne 'user') {
            throw 'Development deployment requires an administrator user session. Pass -SessionTokenFile.'
        }
        $packJson = & $packCli --output json pikg info $packagePath
    } else {
        Write-Host "Building $appDid $appVersion for $expectedZone"
        foreach ($step in 'build', 'pikg:doctor') {
            & $npm run $step
            if ($LASTEXITCODE -ne 0) { throw "npm run $step failed (exit $LASTEXITCODE)." }
        }
        & $packCli pikg build $metaDir
        if ($LASTEXITCODE -ne 0) { throw "pikg build failed (exit $LASTEXITCODE)." }
        Write-Host "Packing $outputDir"
        $packJson = & $packCli --output json pikg pack $outputDir
    }
    if ($LASTEXITCODE -ne 0) { throw "PIKG packaging or inspection failed (exit $LASTEXITCODE)." }
    $packed = ($packJson -join "`n") | ConvertFrom-Json
    if ($Dev -and ($packed.data.valid -ne $true -or $packed.data.app.did -cne $appDid -or
        $packed.data.app.owner -cne $channel.owner -or $packed.data.app.version -cne $appVersion)) {
        throw "Development PIKG does not match $appDid version $appVersion."
    }
    if ($packed.ok -ne $true -or $packed.data.pikg_digest -notmatch '^sha256:[0-9a-f]{64}$') {
        throw 'The PIKG pack command did not report a valid package digest.'
    }
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
        throw "Packaged PIKG not found: $packagePath"
    }
    $snapshotPath = Join-Path ([IO.Path]::GetTempPath()) ("secret-box-{0}.pikg" -f [Guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath $packagePath -Destination $snapshotPath
    $packageDigest = (Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256).Hash
    if ($packed.data.pikg_digest -ine "sha256:$packageDigest") {
        throw 'The packaged PIKG changed before it could be copied for installation.'
    }

    $installed = Invoke-ZoneCommand -CommandArgs @('app', 'status', $appDid) -AllowMissingApp
    $installArgs = @('app', 'install', '--pikg', $snapshotPath)
    $submit = $true

    if ($null -eq $installed) {
        $planPath = [IO.Path]::ChangeExtension($snapshotPath, '.install-plan.json')
        $inspection = Invoke-ZoneCommand -CommandArgs @('app', 'fetch', '--pikg', $snapshotPath, '--plan', $planPath)
        Assert-InstallReady -Status $inspection.status
        $plan = Get-Content -LiteralPath $planPath -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-PlanApp -Plan $plan
        if ($plan.plan_use -cne 'FRESH_INSTALL') {
            throw "Expected a fresh install plan, got '$($plan.plan_use)'."
        }
        $installArgs += @('--plan', $planPath)
        Write-Host 'Submitting first install...'
    } elseif ($installed.app_did -cne $appDid) {
        throw "The Zone reported an unexpected App DID '$($installed.app_did)'."
    } elseif ($installed.app_version -ceq $appVersion -and
        (Test-DeploymentDigest $installed.desired_deployment) -and
        (Test-DeploymentDigest $installed.last_successful_deployment)) {
        $submit = $false
        Write-Host "The Zone already has this PIKG deployed ($appVersion)."
    } else {
        $versionOrder = Compare-PikgVersion -Left $appVersion -Right $installed.app_version
        if ($versionOrder -le 0) {
            throw "Package version $appVersion must be newer than installed version $($installed.app_version). Update the AppDoc version and PIKG filename."
        }
        try {
            $preview = Invoke-ZoneCommand -CommandArgs ($installArgs + '--dry-run')
        } catch {
            throw "Upgrade preflight failed. $($_.Exception.Message)"
        }
        Assert-PlanApp -Plan $preview.plan
        switch -CaseSensitive ($preview.plan.plan_use) {
            'UPGRADE' {
                Assert-InstallReady -Status $preview.status
                $current = Invoke-ZoneCommand -CommandArgs @('app', 'status', $appDid)
                if ($current.app_did -cne $appDid -or $current.app_version -cne $installed.app_version -or
                    $current.desired_deployment.pikg_digest -cne $installed.desired_deployment.pikg_digest -or
                    $current.active_tasks.Count -gt 0) {
                    throw 'The current deployment changed or a Zone task is active. Check App status before retrying.'
                }
                Write-Host 'Submitting upgrade...'
            }
            'SATISFIED' {
                $submit = $false
                Write-Host "The Zone already satisfies the requested package version $appVersion."
            }
            default { throw "Upgrade unavailable (plan: '$($preview.plan.plan_use)'). Check the package version." }
        }
    }

    if ($submit) {
        $deployment = Invoke-ZoneCommand -CommandArgs $installArgs -Timeout '10m'
        if ($deployment.action -eq 'satisfied') {
            Write-Host 'The Zone already satisfies the requested deployment.'
        } else {
            if ($deployment.status.task_outcome -cne 'Succeeded') {
                throw "Install task '$($deployment.task_id)' did not report Succeeded."
            }
            Write-Host "Install task $($deployment.task_id) succeeded."
        }
    }

    $status = Invoke-ZoneCommand -CommandArgs @('app', 'status', $appDid)
    if ($status.app_did -cne $appDid -or $status.app_version -cne $appVersion -or
        -not (Test-DeploymentDigest $status.desired_deployment) -or
        -not (Test-DeploymentDigest $status.last_successful_deployment)) {
        throw "Final Zone status does not match $appDid $appVersion (sha256:$packageDigest)."
    }
    $status | ConvertTo-Json -Depth 20
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    $exitCode = 1
} finally {
    if ($planPath) {
        Remove-Item -LiteralPath $planPath -ErrorAction SilentlyContinue
    }
    if ($snapshotPath) {
        Remove-Item -LiteralPath $snapshotPath -ErrorAction SilentlyContinue
    }
    if ($loginTokenPath) {
        Remove-Item -LiteralPath $loginTokenPath -ErrorAction SilentlyContinue
    }
    if ([IO.Directory]::Exists($configRoot)) {
        try {
            [IO.Directory]::Delete($configRoot)
        } catch [IO.IOException] {
            # The CLI can retain files here while it cleans up staging.
        } catch [UnauthorizedAccessException] {
            # Leave files owned by the CLI in place.
        }
    }
    if ($lockHeld) {
        $lock.ReleaseMutex()
    }
    if ($lock) {
        $lock.Dispose()
    }
    if ($locationPushed) {
        Pop-Location
    }
    try {
        [Console]::OutputEncoding = $previousOutputEncoding
    } catch {
        # The console can be gone when the host closed the pipeline.
    }
}

exit $exitCode
