param([string]$Root = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($Root)
function Get-AssetSha256([string]$Path) {
  $algorithm = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $stream.Dispose(); $algorithm.Dispose() }
}
$vendorManifest = Join-Path $Root 'assets\vendor\manifest.json'
if (!(Test-Path -LiteralPath $vendorManifest)) { throw 'Manifesto dos modelos locais ausente.' }
$vendor = Get-Content -LiteralPath $vendorManifest -Raw | ConvertFrom-Json
foreach ($asset in $vendor.assets) {
  $path = Join-Path $Root $asset.path
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Ativo MediaPipe ausente: $($asset.path)" }
  $file = Get-Item -LiteralPath $path
  if ($file.Length -ne $asset.bytes -or (Get-AssetSha256 $path) -ne $asset.sha256) {
    throw "Integridade MediaPipe invalida: $($asset.path)"
  }
}
$files = @('index.html', 'sw.js', 'manifest.webmanifest', 'prompt_original_hair.txt', 'prompt_reference_hair.txt')
foreach ($folder in @('js', 'css', 'assets')) {
  $files += Get-ChildItem -LiteralPath (Join-Path $Root $folder) -File -Recurse | ForEach-Object {
    $_.FullName.Substring($Root.Length + 1).Replace('\', '/')
  }
}
$assets = @($files | Where-Object { $_ -ne 'assets/app-manifest.json' } | Sort-Object -Unique | ForEach-Object {
  $file = Get-Item -LiteralPath (Join-Path $Root $_)
  [ordered]@{ path = $_; bytes = $file.Length; sha256 = (Get-AssetSha256 $file.FullName) }
})
$manifest = [ordered]@{ version = '4.1.1'; algorithm = 'SHA-256'; assets = $assets }
$json = ($manifest | ConvertTo-Json -Depth 6).Replace("`r`n", "`n") + "`n"
$destination = Join-Path $Root 'assets\app-manifest.json'
if (!(Test-Path -LiteralPath $destination) -or [IO.File]::ReadAllText($destination) -ne $json) {
  [IO.File]::WriteAllText($destination, $json, (New-Object Text.UTF8Encoding($false)))
}
Write-Output ("Ativos verificados: {0}; modelos locais: {1:N1} MiB." -f $assets.Count, (($vendor.assets | Measure-Object -Property bytes -Sum).Sum / 1MB))
