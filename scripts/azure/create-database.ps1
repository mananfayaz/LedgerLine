# Creates Ledgerline's PostgreSQL server in Azure and connects the app to it.
#
#   powershell -ExecutionPolicy Bypass -File scripts\azure\create-database.ps1
#
# The admin password is generated here, used once to create the server, and
# stored only in the app's settings (as part of DATABASE_URL). It is never
# printed or saved to a file. To change it later:
#   az postgres flexible-server update --admin-password ...  (then update DATABASE_URL)
#
# The server starts with NO firewall rules, so nothing can connect to it yet.
# Allowing the app's addresses is a separate step.

param(
  [string]$ResourceGroup = "ledgerline-rg",
  [string]$App = "ledgerline-gh0rl",
  [string]$Server = "ledgerline-db-gh0rl",   # a region code is added (see below)
  # Tried in order; the first one Azure accepts is used.
  [string[]]$Locations = @("centralindia", "southeastasia", "uaenorth", "eastasia")
)
$ErrorActionPreference = "Stop"

$az = "az"
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  $az = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd"
}
function Invoke-Az {
  & $az @args
  if ($LASTEXITCODE -ne 0) { throw "az $($args[0..2] -join ' ') failed" }
}

# A random 32-character password with upper case, lower case and digits.
# Letters and digits only, so it is safe inside a URL without escaping.
$chars = [char[]]"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
do {
  $bytes = New-Object byte[] 32
  $rng.GetBytes($bytes)
  $password = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
} until ($password -cmatch "[A-Z]" -and $password -cmatch "[a-z]" -and $password -match "[0-9]")

# The server's name ends with a short region code, e.g. ledgerline-db-gh0rl-sea.
# A refused attempt keeps its name reserved for a while, so each region
# needs a name of its own.
$codes = @{ centralindia = "cin"; southeastasia = "sea"; uaenorth = "uaen"; eastasia = "ea" }
$existing = & $az postgres flexible-server list --resource-group $ResourceGroup --query "[?starts_with(name, '$Server-')].name | [0]" -o tsv
if ($existing) {
  # A run that stopped halfway already made the server, and its password is
  # gone. Give it the new one, so the server and DATABASE_URL match again.
  $Server = $existing
  Write-Host "1/3 Server '$Server' already exists: setting a new admin password..."
  Invoke-Az postgres flexible-server update `
    --name $Server --resource-group $ResourceGroup --admin-password $password --output none
} else {
  # New trial subscriptions are sometimes refused a size in a region
  # ("SkuNotAvailable") even though the region offers it. A refusal costs
  # nothing and comes back in seconds, so try nearby regions in order.
  $created = $null
  foreach ($loc in $Locations) {
    $name = "$Server-$($codes[$loc])"
    Write-Host "1/3 Creating PostgreSQL server '$name' in $loc (Burstable B1ms, 32 GB, version 18)."
    Write-Host "    This takes 5-10 minutes..."
    # --public-access None: reachable over the internet only through firewall
    #   rules, and there are none yet, so nothing can connect.
    # --output none: the create command would otherwise print the password.
    $ErrorActionPreference = "Continue"   # so az's error text can be read below
    $errors = & $az postgres flexible-server create `
      --name $name --resource-group $ResourceGroup --location $loc `
      --tier Burstable --sku-name Standard_B1ms --storage-size 32 --version 18 `
      --admin-user ledgerline_admin --admin-password $password `
      --public-access None --zonal-resiliency Disabled --backup-retention 7 `
      --yes --output none 2>&1 | Out-String
    $ok = $LASTEXITCODE -eq 0
    $ErrorActionPreference = "Stop"
    if ($ok) { $created = $loc; $Server = $name; break }
    if ($errors -match "SkuNotAvailable|restricted|not available|not supported|already used") {
      Write-Host "    Not allowed in $loc for this subscription; trying the next region."
      continue
    }
    Write-Host $errors
    throw "Creating the server failed (see the message above)"
  }
  if (-not $created) { throw "No region in the list accepted the server: $($Locations -join ', ')" }
  Write-Host "    Created '$Server' in $created."
}

Write-Host "2/3 Creating the 'ledgerline' database..."
$hasDb = & $az postgres flexible-server db list --server-name $Server --resource-group $ResourceGroup --query "[?name=='ledgerline'].name" -o tsv
if (-not $hasDb) { Invoke-Az postgres flexible-server db create `
  --server-name $Server --resource-group $ResourceGroup --name ledgerline --output none }

Write-Host "3/3 Giving the app its DATABASE_URL..."
# verify-full: the connection is encrypted AND the server's certificate is checked.
$url = "postgres://ledgerline_admin:$password@$Server.postgres.database.azure.com:5432/ledgerline?sslmode=verify-full"
Invoke-Az webapp config appsettings set `
  --name $App --resource-group $ResourceGroup --settings "DATABASE_URL=$url" --output none

$password = $null
$url = $null
Write-Host "Done. The database exists and the app knows how to reach it (no firewall rules yet)."
