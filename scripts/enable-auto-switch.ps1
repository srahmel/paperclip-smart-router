<#
.SYNOPSIS
  Enables Smart Router automatic switching for one Paperclip company.

.DESCRIPTION
  Creates a dedicated, expiring Paperclip board API key, stores it as a
  Paperclip-managed company secret and binds that secret to the Smart Router
  plugin settings. The key value is never printed, logged or written to disk:
  it only lives in this PowerShell process until it is stored in Paperclip.

  Requirements:
  - Run from (or point -PaperclipDir at) the Paperclip source checkout.
  - The Paperclip CLI is signed in as an instance admin for -ApiBase
    (pnpm paperclipai auth login --instance-admin --api-base <ApiBase>).

  Paperclip board API keys cannot be scoped: the key has the rights of the
  board user who creates it. The plugin only uses it for the agent
  configuration, revision, rollback and wakeup endpoints (see docs/security.md).
  Revoke it with: pnpm paperclipai token board revoke <keyId>

.EXAMPLE
  ./scripts/enable-auto-switch.ps1 -PaperclipDir C:\src\paperclip -TtlDays 90
#>
[CmdletBinding()]
param(
  [string]$PaperclipDir = (Get-Location).Path,
  [string]$ApiBase = "http://127.0.0.1:3100",
  [string]$CompanyId,
  [ValidateRange(1, 365)][int]$TtlDays = 90,
  [string]$PluginKey = "srahmel.smart-router"
)

$ErrorActionPreference = "Stop"
$uri = [Uri]$ApiBase
if ($uri.Host -notin @("127.0.0.1", "localhost", "::1", "[::1]")) { throw "ApiBase must point to this machine." }
$ApiBase = $uri.GetLeftPart([UriPartial]::Authority)

$token = $null
Push-Location $PaperclipDir
try {
  Write-Host "Creating a dedicated board API key (expires in $TtlDays days)..."
  $raw = (& pnpm -s paperclipai token board create --name "smart-router-auto-switch" --ttl-days $TtlDays --api-base $ApiBase --json 2>$null) -join "`n"
  if ($LASTEXITCODE -ne 0 -or $raw.IndexOf("{") -lt 0) {
    throw "Could not create the key. Sign in first: pnpm paperclipai auth login --instance-admin --api-base $ApiBase"
  }
  $created = $raw.Substring($raw.IndexOf("{")) | ConvertFrom-Json
  $key = if ($created.key) { $created.key } else { $created }
  $token = $key.token
  if (-not $token) { throw "The CLI did not return a key." }
  $headers = @{ Authorization = "Bearer $token"; Accept = "application/json" }

  if (-not $CompanyId) {
    $companies = @(Invoke-RestMethod -Method Get -Uri "$ApiBase/api/companies" -Headers $headers)
    if ($companies.Count -ne 1) {
      $companies | ForEach-Object { Write-Host "  $($_.id)  $($_.name)" }
      throw "Several companies found. Re-run with -CompanyId <id>. (The new key $($key.id) was created; revoke it with: pnpm paperclipai token board revoke $($key.id))"
    }
    $CompanyId = $companies[0].id
  }

  Write-Host "Storing the key as a Paperclip secret..."
  $secretBody = @{
    name        = "Smart Router API key ($(Get-Date -Format 'yyyy-MM-dd'))"
    description = "Board API key $($key.id) used by the Smart Router plugin for automatic model and CLI switching. Expires $($key.expiresAt)."
    value       = $token
  } | ConvertTo-Json
  $secret = Invoke-RestMethod -Method Post -Uri "$ApiBase/api/companies/$CompanyId/secrets" -Headers $headers -ContentType "application/json" -Body $secretBody
  $secretBody = $null

  Write-Host "Binding the secret to the Smart Router plugin settings..."
  $configBody = @{
    companyId  = $CompanyId
    configJson = @{
      paperclipApiBase = $ApiBase
      paperclipApiKey  = @{ type = "secret_ref"; secretId = $secret.id }
    }
  } | ConvertTo-Json -Depth 5
  Invoke-RestMethod -Method Post -Uri "$ApiBase/api/plugins/$PluginKey/config" -Headers $headers -ContentType "application/json" -Body $configBody | Out-Null

  Write-Host ""
  Write-Host "Done. Key id: $($key.id), expires: $($key.expiresAt), secret id: $($secret.id)"
  Write-Host "Set the router mode to ""auto"" on the Smart Router Settings tab to switch automatically."
}
finally {
  $token = $null
  $headers = $null
  $created = $null
  $raw = $null
  Pop-Location
}
