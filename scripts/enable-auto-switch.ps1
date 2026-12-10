<#
.SYNOPSIS
  Enables Smart Router automatic switching for one Paperclip company (Windows wrapper).

.DESCRIPTION
  Runs scripts/enable-auto-switch.mjs, the cross-platform setup script, with
  the same options. It creates a dedicated, expiring Paperclip board API key,
  stores it as a Paperclip-managed company secret and binds that secret to the
  Smart Router plugin settings. The key value is never printed, logged or
  written to disk.

  Requirements:
  - Run from (or point -PaperclipDir at) the Paperclip source checkout.
  - The Paperclip CLI is signed in as an instance admin for -ApiBase
    (pnpm paperclipai auth login --instance-admin --api-base <ApiBase>).

  On Linux and macOS run the Node script directly:
    node scripts/enable-auto-switch.mjs --ttl-days 90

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
$script = Join-Path $PSScriptRoot "enable-auto-switch.mjs"
$arguments = @($script, "--paperclip-dir", $PaperclipDir, "--api-base", $ApiBase, "--ttl-days", "$TtlDays", "--plugin-key", $PluginKey)
if ($CompanyId) { $arguments += @("--company-id", $CompanyId) }
& node @arguments
exit $LASTEXITCODE
