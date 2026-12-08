# Lets the web app (and nothing else) through the database firewall.
#
#   powershell -ExecutionPolicy Bypass -File scripts\azure\allow-app.ps1
#
# App Service sends traffic out from one of a fixed list of addresses
# ("possible outbound IPs"). This adds one firewall rule per address, and
# removes rules for addresses the app no longer uses. Re-run it if the app
# moves to another plan or region.

param(
  [string]$ResourceGroup = "ledgerline-rg",
  [string]$App = "ledgerline-gh0rl",
  [string]$Server = "ledgerline-db-gh0rl-uaen"
)
$ErrorActionPreference = "Stop"

$az = "az"
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  $az = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd"
}

$ips = (& $az webapp show -n $App -g $ResourceGroup --query possibleOutboundIpAddresses -o tsv).Split(",") |
  ForEach-Object { $_.Trim() } | Where-Object { $_ } | Sort-Object -Unique
if (-not $ips) { throw "Could not read the app's outbound addresses" }
Write-Host "The app can use $($ips.Count) outbound addresses."

# Remove old app rules first (an address the app stopped using must not stay allowed).
$old = & $az postgres flexible-server firewall-rule list --server-name $Server -g $ResourceGroup --query "[?starts_with(name, 'app-out-')].name" -o tsv
foreach ($rule in @($old | Where-Object { $_ })) {
  & $az postgres flexible-server firewall-rule delete --server-name $Server -g $ResourceGroup --name $rule --yes --output none
}

$template = Join-Path $PSScriptRoot "firewall.json"
$params = @{ server = @{ value = $Server }; ips = @{ value = @($ips) } } | ConvertTo-Json -Depth 4 -Compress
$paramsFile = New-TemporaryFile
Set-Content -Path $paramsFile -Value "{`"`$schema`":`"https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#`",`"contentVersion`":`"1.0.0.0`",`"parameters`":$params}" -Encoding ascii
Write-Host "Adding one firewall rule per address (one at a time; this takes a few minutes)..."
& $az deployment group create -g $ResourceGroup --name allow-app-firewall --template-file $template --parameters "@$paramsFile" --output none
$failed = $LASTEXITCODE -ne 0
Remove-Item $paramsFile
if ($failed) { throw "Adding the firewall rules failed" }

$rules = & $az postgres flexible-server firewall-rule list --server-name $Server -g $ResourceGroup -o json | ConvertFrom-Json
$appRules = @($rules | Where-Object { $_.name -like "app-out-*" })
Write-Host "Done: $($appRules.Count) firewall rules for the app's $($ips.Count) addresses; $(@($rules).Count - $appRules.Count) other rules."
