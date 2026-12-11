param(
  [int]$Port = 8765,
  [switch]$NoBrowser,
  [switch]$RequirePairing,
  [string]$PairingPin = ''
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (Test-Path -LiteralPath (Join-Path $Root 'prepare_assets.ps1')) {
  & (Join-Path $Root 'prepare_assets.ps1') -Root $Root
}

function Assert-PathComponent([string]$Component) {
  if ([string]::IsNullOrEmpty($Component) -or $Component -in @('.', '..') -or
      $Component.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or
      $Component.EndsWith('.') -or $Component.EndsWith(' ') -or
      $Component -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') { throw 'Nome de arquivo ou pasta invalido.' }
}

function Resolve-ContainedPath([string]$Base, [string]$Relative) {
  $basePath = [IO.Path]::GetFullPath($Base).TrimEnd('\', '/')
  if ([IO.Path]::IsPathRooted($Relative)) { throw 'Caminho absoluto nao permitido.' }
  $current = $basePath
  if (Test-Path -LiteralPath $current) {
    if (([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Links nao permitidos.' }
  }
  if ($Relative) {
    foreach ($part in $Relative.Replace('/', '\').Split('\')) {
      Assert-PathComponent $part
      $current = Join-Path $current $part
      if (Test-Path -LiteralPath $current) {
        if (([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Links nao permitidos.' }
      }
    }
  }
  $full = [IO.Path]::GetFullPath($current)
  if (-not $full.Equals($basePath, [StringComparison]::OrdinalIgnoreCase) -and
      -not $full.StartsWith($basePath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Caminho fora da pasta permitida.' }
  return $full
}

function Drain-AvailableBody($Stream) {
  # Drain already-arrived small request bodies before closing, avoiding a TCP reset
  # that could discard the error response. Never wait for an untrusted sender.
  $discard = [byte[]]::new(8192)
  $drained = 0
  while ($Stream.DataAvailable -and $drained -lt 65536) {
    $read = $Stream.Read($discard, 0, $discard.Length)
    if ($read -le 0) { break }
    $drained += $read
  }
}

function Send-ApiError($Stream, [string]$Status, [string]$Message) {
  Drain-AvailableBody $Stream
  $bytes = [Text.Encoding]::UTF8.GetBytes((@{ ok = $false; error = $Message } | ConvertTo-Json -Compress))
  $head = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $Status`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($bytes.Length)`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n")
  $Stream.Write($head, 0, $head.Length)
  $Stream.Write($bytes, 0, $bytes.Length)
}

function Send-JsonResponse($Stream, [string]$Status, $Value) {
  Drain-AvailableBody $Stream
  $bytes = [Text.Encoding]::UTF8.GetBytes(($Value | ConvertTo-Json -Compress -Depth 6))
  $head = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $Status`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($bytes.Length)`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n")
  $Stream.Write($head, 0, $head.Length)
  $Stream.Write($bytes, 0, $bytes.Length)
}

function Read-SmallJsonBody($Stream, $Headers) {
  $length = 0
  if ($Headers['Content-Type'] -notmatch '^application/json(?:;|$)' -or
      -not [int]::TryParse($Headers['Content-Length'], [ref]$length) -or $length -lt 1 -or $length -gt 4096) { throw 'JSON invalido.' }
  $bytes = [byte[]]::new($length)
  $offset = 0
  while ($offset -lt $length) {
    $read = $Stream.Read($bytes, $offset, $length - $offset)
    if ($read -le 0) { throw 'Corpo incompleto.' }
    $offset += $read
  }
  return ([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
}

$Rng = [Security.Cryptography.RandomNumberGenerator]::Create()
if ($PairingPin -and $PairingPin -notmatch '^\d{8}$') { throw 'O PIN deve ter oito digitos.' }
if (-not $PairingPin) {
  $random = [byte[]]::new(4)
  $Rng.GetBytes($random)
  $PairingPin = ([BitConverter]::ToUInt32($random, 0) % 100000000).ToString('D8')
}
$PairingSessions = @{}
$PairingAttempts = @{}

$AllowedHosts = @('localhost', '127.0.0.1')
foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
  foreach ($address in $adapter.GetIPProperties().UnicastAddresses) {
    if ($address.Address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) { $AllowedHosts += $address.Address.ToString() }
  }
}

# Pick an available port starting from $Port (bind Any so LAN mobile devices can connect cleanly; fallback Loopback)
$Listener = $null
for ($p = $Port; $p -lt ($Port + 30); $p++) {
  try {
    $Listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $p)
    $Listener.Start()
    $Port = $p
    break
  } catch {
    try {
      $Listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
      $Listener.Start()
      $Port = $p
      break
    } catch {
      $Listener = $null
    }
  }
}

if (-not $Listener) {
  Write-Error "Nao foi possivel iniciar o servidor local."
  exit 1
}

$Url = "http://127.0.0.1:$Port/"
$LanIp = $null
try {
  $LanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -First 1 -ExpandProperty IPAddress)
} catch {}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  Split & Merge Studio rodando em: $Url" -ForegroundColor Green
if ($LanIp) {
  Write-Host "  Acesso Mobile (mesmo Wi-Fi): http://${LanIp}:$Port/" -ForegroundColor Cyan
}
Write-Host "  PIN para parear dispositivos da rede: $PairingPin" -ForegroundColor Yellow
Write-Host "  O PIN permite salvar/abrir pastas no PC. A sessao expira em 8 horas." -ForegroundColor Gray
Write-Host "  (Mantenha esta janela aberta enquanto usar o app)" -ForegroundColor Gray
Write-Host "  Pressione Ctrl+C para encerrar." -ForegroundColor Gray
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host ""

if (-not $NoBrowser) {
  Start-Process $Url
}

$MimeTypes = @{
  '.html' = 'text/html; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.webmanifest' = 'application/manifest+json; charset=utf-8'
  '.wasm' = 'application/wasm'
  '.mjs' = 'application/javascript; charset=utf-8'
  '.txt' = 'text/plain; charset=utf-8'
  '.png'  = 'image/png'
  '.jpg'  = 'image/jpeg'
  '.jpeg' = 'image/jpeg'
  '.webp' = 'image/webp'
  '.svg'  = 'image/svg+xml'
  '.ico'  = 'image/x-icon'
}

try {
  while ($true) {
    $Client = $Listener.AcceptTcpClient()
    try {
      $Stream = $Client.GetStream()
      $Stream.ReadTimeout = 5000
      $Stream.WriteTimeout = 5000
      # Read exactly the header so no text reader buffers or corrupts a UTF-8 body.
      $headerBytes = [Collections.Generic.List[byte]]::new()
      while ($headerBytes.Count -lt 16384) {
        $value = $Stream.ReadByte()
        if ($value -lt 0) { break }
        $headerBytes.Add([byte]$value)
        $n = $headerBytes.Count
        if ($n -ge 4 -and $headerBytes[$n-4] -eq 13 -and $headerBytes[$n-3] -eq 10 -and $headerBytes[$n-2] -eq 13 -and $headerBytes[$n-1] -eq 10) { break }
      }
      $headerText = [Text.Encoding]::ASCII.GetString($headerBytes.ToArray())
      if (-not $headerText.EndsWith("`r`n`r`n")) { Send-ApiError $Stream '431 Request Header Fields Too Large' 'Cabecalho invalido.'; continue }
      $headerLines = $headerText -split "`r`n"
      $RequestLine = $headerLines[0]

      if ($RequestLine) {
        $Headers = @{}
        foreach ($HeaderLine in ($headerLines | Select-Object -Skip 1)) {
          if ([string]::IsNullOrEmpty($HeaderLine)) { break }
          $ColonIdx = $HeaderLine.IndexOf(':')
          if ($ColonIdx -gt 0) {
            $HName = $HeaderLine.Substring(0, $ColonIdx).Trim()
            $HVal = $HeaderLine.Substring($ColonIdx + 1).Trim()
            $Headers[$HName] = $HVal
          }
        }

        $Parts = $RequestLine.Split(' ')
        $Method = if ($Parts.Length -ge 1) { $Parts[0].ToUpperInvariant() } else { 'GET' }
        $RawPath = if ($Parts.Length -ge 2) { $Parts[1] } else { '/' }
        if (-not $RawPath.StartsWith('/')) { throw 'Destino invalido.' }
        $CleanPath = ($RawPath -split '\?')[0]
        $CleanPath = [System.Uri]::UnescapeDataString($CleanPath)
        $authority = $null
        if (-not $Headers.ContainsKey('Host') -or -not [Uri]::TryCreate(('http://' + $Headers['Host']), [UriKind]::Absolute, [ref]$authority) -or
            $authority.Port -ne $Port -or $authority.Host -notin $AllowedHosts -or $authority.UserInfo -or $authority.AbsolutePath -ne '/') {
          Send-ApiError $Stream '403 Forbidden' 'Host nao autorizado.'; continue
        }
        if ($CleanPath.StartsWith('/api/', [StringComparison]::OrdinalIgnoreCase)) {
          if (($Headers.ContainsKey('Origin') -and $Headers['Origin'] -ne $authority.GetLeftPart([UriPartial]::Authority)) -or
              $Headers['Sec-Fetch-Site'] -eq 'cross-site' -or $Headers['X-SplitMerge-Request'] -ne '1') {
            Send-ApiError $Stream '403 Forbidden' 'Requisicao local obrigatoria.'; continue
          }
          $expectedMethod = if ($CleanPath -in @('/api/data-folders', '/api/pairing-status')) { 'GET' } else { 'POST' }
          if ($Method -ne $expectedMethod) { Send-ApiError $Stream '405 Method Not Allowed' 'Metodo nao permitido.'; continue }

          $remoteIp = $Client.Client.RemoteEndPoint.Address.ToString()
          $localClient = [Net.IPAddress]::IsLoopback($Client.Client.RemoteEndPoint.Address) -and -not $RequirePairing
          $now = [DateTime]::UtcNow
          foreach ($key in @($PairingSessions.Keys)) { if ($PairingSessions[$key].expires -le $now) { $PairingSessions.Remove($key) } }
          foreach ($key in @($PairingAttempts.Keys)) { if ($PairingAttempts[$key].until -le $now) { $PairingAttempts.Remove($key) } }
          $sessionToken = [string]$Headers['X-SplitMerge-Session']
          $session = if ($sessionToken) { $PairingSessions[$sessionToken] } else { $null }
          $paired = $localClient -or ($session -and $session.ip -eq $remoteIp -and $session.origin -eq $authority.GetLeftPart([UriPartial]::Authority))
          if ($CleanPath -eq '/api/pairing-status') {
            Send-JsonResponse $Stream '200 OK' @{ requiresPairing = (-not $localClient); paired = [bool]$paired }
            continue
          }
          if ($CleanPath -eq '/api/pair') {
            $attempt = $PairingAttempts[$remoteIp]
            if ($attempt -and $attempt.count -ge 5) { Send-ApiError $Stream '429 Too Many Requests' 'Aguarde dois minutos antes de tentar outro PIN.'; continue }
            $request = Read-SmallJsonBody $Stream $Headers
            if ([string]$request.pin -cne $PairingPin) {
              if (-not $attempt) { $attempt = @{ count = 0; until = $now.AddMinutes(2) }; $PairingAttempts[$remoteIp] = $attempt }
              $attempt.count++
              Send-ApiError $Stream '403 Forbidden' 'PIN incorreto.'; continue
            }
            $PairingAttempts.Remove($remoteIp)
            if ($PairingSessions.Count -ge 32) { Send-ApiError $Stream '429 Too Many Requests' 'Limite de dispositivos pareados atingido. Reinicie o servidor para revogar sessoes.'; continue }
            $secret = [byte[]]::new(32)
            $Rng.GetBytes($secret)
            $sessionToken = [BitConverter]::ToString($secret).Replace('-', '').ToLowerInvariant()
            $PairingSessions[$sessionToken] = @{ ip = $remoteIp; origin = $authority.GetLeftPart([UriPartial]::Authority); expires = $now.AddHours(8) }
            Send-JsonResponse $Stream '200 OK' @{ token = $sessionToken; expiresIn = 28800 }
            continue
          }
          if (-not $paired) { Send-JsonResponse $Stream '401 Unauthorized' @{ ok = $false; code = 'PAIRING_REQUIRED'; error = 'Pareie este dispositivo com o PIN exibido no PC.' }; continue }
          if ($CleanPath -eq '/api/unpair') {
            if ($sessionToken) { $PairingSessions.Remove($sessionToken) }
            Send-JsonResponse $Stream '200 OK' @{ ok = $true }; continue
          }
        } elseif ($Method -notin @('GET', 'HEAD')) { Send-ApiError $Stream '405 Method Not Allowed' 'Metodo nao permitido.'; continue }

        # API: Data folders list
        if ($CleanPath -eq '/api/data-folders') {
          $dataDir = Resolve-ContainedPath (Join-Path $Root 'data') ''
          if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir | Out-Null }
          $subDirs = Get-ChildItem -LiteralPath $dataDir -Directory | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0 } | Sort-Object {
            $num = 0
            if ([int]::TryParse($_.Name, [ref]$num)) { $num } else { -1 }
          } -Descending
          $names = @($subDirs | ForEach-Object { $_.Name })
          $defaultF = if ($names.Count -gt 0) { $names[0] } else { '' }
          $json = @{ folders = $names; defaultFolder = $defaultF } | ConvertTo-Json -Compress
          $Body = [System.Text.Encoding]::UTF8.GetBytes($json)
          $Header = "HTTP/1.1 200 OK`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($Body.Length)`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
          $Stream.Write([System.Text.Encoding]::ASCII.GetBytes($Header), 0, $Header.Length)
          $Stream.Write($Body, 0, $Body.Length)
          continue
        }

        # API: Save image to /data/<folder>/<filename>
        if ($CleanPath -eq '/api/save-image' -and $Method -eq 'POST') {
          $contentLen = 0
          if ($Headers.ContainsKey('Content-Length')) {
            [int]::TryParse($Headers['Content-Length'], [ref]$contentLen) | Out-Null
          }
          if ($Headers['Content-Type'] -notmatch '^application/json(?:;|$)') { Send-ApiError $Stream '415 Unsupported Media Type' 'Use application/json.'; continue }
          if ($contentLen -le 0 -or $contentLen -gt 134217728) { Send-ApiError $Stream '413 Payload Too Large' 'Limite de envio: 128 MiB.'; continue }
          $bodyBytes = New-Object byte[] $contentLen
          $readTotal = 0
          while ($readTotal -lt $contentLen) {
            $r = $Stream.Read($bodyBytes, $readTotal, $contentLen - $readTotal)
            if ($r -le 0) { break }
            $readTotal += $r
          }
          if ($readTotal -ne $contentLen) { throw 'Corpo incompleto.' }
          $bodyStr = [Text.Encoding]::UTF8.GetString($bodyBytes, 0, $readTotal)
          $reqObj = $bodyStr | ConvertFrom-Json

          $filename = [string]$reqObj.filename
          if ([string]::IsNullOrEmpty($filename)) { $filename = "imagem_" + (Get-Date -Format "yyyyMMdd_HHmmss") + ".png" }
          Assert-PathComponent $filename
          if (-not $filename.EndsWith('.png', [System.StringComparison]::OrdinalIgnoreCase)) { $filename += '.png' }
          Assert-PathComponent $filename

          $folder = [string]$reqObj.folder
          $targetDir = Resolve-ContainedPath (Join-Path $Root 'data') $folder
          $targetPath = Resolve-ContainedPath $targetDir $filename

          # Strip base64 header if present (e.g. data:image/png;base64,...)
          $b64 = [string]$reqObj.dataUrl
          $prefix = 'data:image/png;base64,'
          if (-not $b64.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'Imagem PNG obrigatoria.' }
          $b64 = $b64.Substring($prefix.Length)
          $bytes = [System.Convert]::FromBase64String($b64)
          $signature = @(137, 80, 78, 71, 13, 10, 26, 10)
          if ($bytes.Length -lt 8) { throw 'PNG invalido.' }
          for ($i = 0; $i -lt 8; $i++) { if ($bytes[$i] -ne $signature[$i]) { throw 'PNG invalido.' } }
          [IO.Directory]::CreateDirectory($targetDir) | Out-Null
          [System.IO.File]::WriteAllBytes($targetPath, $bytes)

          $relSaved = if ($folder) { "data/$folder/$filename" } else { "data/$filename" }
          $resJson = @{ ok = $true; path = $relSaved; fullPath = $targetPath; bytes = $bytes.Length } | ConvertTo-Json -Compress
          $Body = [System.Text.Encoding]::UTF8.GetBytes($resJson)
          $Header = "HTTP/1.1 200 OK`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($Body.Length)`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
          $Stream.Write([System.Text.Encoding]::ASCII.GetBytes($Header), 0, $Header.Length)
          $Stream.Write($Body, 0, $Body.Length)
          continue
        }

        # API: Open data folder in Windows Explorer
        if ($CleanPath -eq '/api/open-data-folder') {
          $folder = if ($RawPath.Contains('folder=')) { ($RawPath -split 'folder=')[1].Split('&')[0] } else { '' }
          $folder = [System.Uri]::UnescapeDataString($folder)
          $targetDir = Resolve-ContainedPath (Join-Path $Root 'data') $folder
          if (-not (Test-Path $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }
          Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $targetDir + '"')
          $resJson = '{"ok":true}'
          $Body = [System.Text.Encoding]::UTF8.GetBytes($resJson)
          $Header = "HTTP/1.1 200 OK`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($Body.Length)`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
          $Stream.Write([System.Text.Encoding]::ASCII.GetBytes($Header), 0, $Header.Length)
          $Stream.Write($Body, 0, $Body.Length)
          continue
        }

        if ($CleanPath -eq '/') { $CleanPath = '/index.html' }

        $RelPath = $CleanPath.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
        # Expose web assets only, never .git, browser profiles or saved private images.
        $webPath = $CleanPath.Substring(1)
        if ($webPath -notin @('index.html', 'sw.js', 'manifest.webmanifest', 'prompt_original_hair.txt', 'prompt_reference_hair.txt', 'favicon.ico') -and $webPath -notmatch '^(js|css|assets)/') {
          Send-ApiError $Stream '404 Not Found' 'Arquivo inexistente.'; continue
        }
        if ($webPath -eq 'favicon.ico') { $RelPath = 'launcher\app.ico' }
        $FullPath = Resolve-ContainedPath $Root $RelPath

        # Prevent path traversal outside workspace root
        if (Test-Path -LiteralPath $FullPath -PathType Leaf) {
          $assetStream = [System.IO.File]::OpenRead($FullPath)
          $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
          $ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { 'application/octet-stream' }

          try {
            $Header = "HTTP/1.1 200 OK`r`nContent-Type: $ContentType`r`nContent-Length: $($assetStream.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
            $HeaderBytes = [System.Text.Encoding]::ASCII.GetBytes($Header)
            $Stream.Write($HeaderBytes, 0, $HeaderBytes.Length)
            if ($Method -ne 'HEAD') { $assetStream.CopyTo($Stream, 65536) }
          } finally { $assetStream.Dispose() }
        } else {
          $Body = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
          $Header = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain; charset=utf-8`r`nContent-Length: $($Body.Length)`r`nConnection: close`r`n`r`n"
          $HeaderBytes = [System.Text.Encoding]::ASCII.GetBytes($Header)
          $Stream.Write($HeaderBytes, 0, $HeaderBytes.Length)
          $Stream.Write($Body, 0, $Body.Length)
        }
      }
    } catch {
      try { Send-ApiError $Stream '400 Bad Request' 'Dados ou caminho invalidos.' } catch {}
    } finally {
      $Client.Close()
    }
  }
} finally {
  $Listener.Stop()
  $Rng.Dispose()
}

