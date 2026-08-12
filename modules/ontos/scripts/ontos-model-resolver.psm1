Set-StrictMode -Version Latest

function Read-OntosModelPolicy {
    param([Parameter(Mandatory)][string]$PolicyPath)

    if (-not (Test-Path -LiteralPath $PolicyPath -PathType Leaf)) {
        throw "model policy not found: $PolicyPath"
    }
    try {
        $policy = Get-Content -Raw -LiteralPath $PolicyPath | ConvertFrom-Json
    } catch {
        throw "invalid model policy JSON: $($_.Exception.Message)"
    }
    if ($policy.version -ne 1 -or -not $policy.claude -or -not $policy.codex) {
        throw "unsupported model policy shape"
    }
    return $policy
}

function Test-SafeModelId {
    param([string]$Model)
    return -not [string]::IsNullOrWhiteSpace($Model) -and $Model -match '^[A-Za-z0-9._-]+$'
}

function ConvertTo-ModelSearchText {
    param([string]$Text)
    $normalized = [regex]::Replace("$Text".ToLowerInvariant(), '[^a-z0-9]+', ' ').Trim()
    return " $normalized "
}

function Test-ModelSignal {
    param([string]$SearchText, [string]$Signal)
    $needle = (ConvertTo-ModelSearchText $Signal).Trim()
    return $needle -and $SearchText.Contains(" $needle ")
}

function Select-CodexEconomyModel {
    param(
        [Parameter(Mandatory)]$Catalog,
        [Parameter(Mandatory)]$Policy
    )

    $models = @($Catalog.models | Where-Object {
        (Test-SafeModelId "$($_.slug)") -and "$($_.visibility)" -ne "hide"
    })
    if ($models.Count -eq 0) { throw "Codex model catalog has no selectable models" }

    $excluded = @($Policy.codex.excludeSignals)
    $eligible = @($models | Where-Object {
        $haystack = ConvertTo-ModelSearchText ("{0} {1}" -f $_.slug, $_.description)
        -not @($excluded | Where-Object { Test-ModelSignal $haystack "$_" }).Count
    })

    foreach ($signal in @($Policy.codex.economySignals)) {
        if ([string]::IsNullOrWhiteSpace("$signal")) { continue }
        $hits = @($eligible | Where-Object {
            $haystack = ConvertTo-ModelSearchText ("{0} {1}" -f $_.slug, $_.description)
            Test-ModelSignal $haystack "$signal"
        } | Sort-Object @{ Expression = {
            $p = 999999
            if ($null -ne $_.priority) { [void][int]::TryParse("$($_.priority)", [ref]$p) }
            $p
        } }, @{ Expression = { "$($_.slug)" } })
        if ($hits.Count -gt 0) { return "$($hits[0].slug)" }
    }

    $fallback = "$($Policy.codex.fallback)".Trim()
    if (Test-SafeModelId $fallback -and @($eligible | Where-Object { "$($_.slug)" -eq $fallback }).Count) {
        return $fallback
    }
    throw "no economy Codex model matched the current catalog"
}

function Get-CodexModelCatalog {
    param([Parameter(Mandatory)][string]$CodexExe)

    $raw = (& $CodexExe debug models 2>$null | Out-String)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) {
        throw "Codex model catalog command failed"
    }
    try {
        return $raw | ConvertFrom-Json
    } catch {
        throw "Codex model catalog returned invalid JSON"
    }
}

function Resolve-OntosEconomyModel {
    param(
        [Parameter(Mandatory)][ValidateSet("claude", "codex")][string]$Backend,
        [Parameter(Mandatory)][string]$PolicyPath,
        [string]$CodexExe = "codex",
        $Catalog = $null
    )

    $policy = Read-OntosModelPolicy $PolicyPath
    if ($Backend -eq "claude") {
        $alias = "$($policy.claude.economyAlias)".Trim()
        if (-not (Test-SafeModelId $alias)) { throw "invalid Claude economy alias in model policy" }
        return $alias
    }

    if ($null -eq $Catalog) { $Catalog = Get-CodexModelCatalog $CodexExe }
    return Select-CodexEconomyModel $Catalog $policy
}

Export-ModuleMember -Function Read-OntosModelPolicy, Test-SafeModelId, Select-CodexEconomyModel, Resolve-OntosEconomyModel
