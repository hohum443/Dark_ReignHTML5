# Play the packaged web game from this folder: serve app\ to this computer only, open it in its own Edge window and
# stop when that window is closed. Needs nothing installed. Play.cmd starts it.
# Saved games live in the browser profile in profile\, so keep that folder and the port number (play.pyw shares both).
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$app = [IO.Path]::GetFullPath((Join-Path $here 'app'))
$profileDir = Join-Path $here 'profile'
$port = 8737

function Show-Message($text) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($text, 'Dark Reign')
}

# Edge holds profile\lockfile while any window of this profile runs
function Test-WindowOpen {
    $lock = Join-Path $profileDir 'lockfile'
    if (-not (Test-Path -LiteralPath $lock)) { return $false }
    try { [IO.File]::Delete($lock); return $false } catch { return $true }
}

$edge = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA) | Where-Object { $_ } |
    ForEach-Object { Join-Path $_ 'Microsoft\Edge\Application\msedge.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $edge) { Show-Message 'Microsoft Edge was not found.'; exit 1 }
if (-not (Test-Path -LiteralPath (Join-Path $app 'index.html'))) {
    Show-Message 'The app folder is missing. Unzip the whole folder first, then start it from there.'; exit 1
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$port/")
try { $listener.Start() } catch {
    if (-not (Test-WindowOpen)) { Show-Message "Port $port is in use by another program."; exit 1 }
    $listener = $null   # the game is already running: just open another window
}

$edgeArgs = @("--user-data-dir=`"$profileDir`"", "--app=http://localhost:$port/", '--no-first-run',
    '--no-default-browser-check', '--disable-background-mode', '--disable-sync', '--start-maximized') + $args
Start-Process -FilePath $edge -ArgumentList $edgeArgs
if (-not $listener) { exit 0 }

$types = @{ '.html' = 'text/html'; '.js' = 'text/javascript'; '.wasm' = 'application/wasm'; '.json' = 'application/json' }

function Send-File($context) {
    $response = $context.Response
    try {
        $path = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart('/')
        if (-not $path) { $path = 'index.html' }
        $full = [IO.Path]::GetFullPath((Join-Path $app $path))
        $response.Headers.Add('Cross-Origin-Opener-Policy', 'same-origin')
        $response.Headers.Add('Cross-Origin-Embedder-Policy', 'require-corp')
        # the data pieces are already on this disk and the page keeps its own unpacked copy
        $cache = 'no-cache'
        if ($path.StartsWith('data/')) { $cache = 'no-store' }
        $response.Headers.Add('Cache-Control', $cache)
        # only files inside app\
        if (-not $full.StartsWith($app + '\', [StringComparison]::OrdinalIgnoreCase) -or -not [IO.File]::Exists($full)) {
            $response.StatusCode = 404
            return
        }
        $type = $types[[IO.Path]::GetExtension($full).ToLower()]
        if (-not $type) { $type = 'application/octet-stream' }
        $response.ContentType = $type
        $file = [IO.File]::OpenRead($full)
        try {
            $response.ContentLength64 = $file.Length
            if ($context.Request.HttpMethod -ne 'HEAD') { $file.CopyTo($response.OutputStream) }
        } finally { $file.Close() }
    } catch {
        # the browser gave up on this request: carry on with the next one
    } finally {
        try { $response.Close() } catch { }
    }
}

$started = Get-Date
$lastCheck = Get-Date
$pending = $listener.GetContextAsync()
while ($true) {
    if ($pending.Wait(500)) {
        Send-File $pending.Result
        $pending = $listener.GetContextAsync()
        continue
    }
    # give Edge a moment to start (it may hand over to another of its processes), then stop once its window is gone
    $now = Get-Date
    if (($now - $started).TotalSeconds -gt 15 -and ($now - $lastCheck).TotalSeconds -gt 2) {
        $lastCheck = $now
        if (-not (Test-WindowOpen)) { break }
    }
}
$listener.Stop()
