# Checks the PowerShell launcher (website/win, served as mendkit.github.io/win) the way people run it:
# piped into Invoke-Expression, in Windows PowerShell 5.1 and in PowerShell 7. MENDKIT_LAUNCH_TEST stops it
# just before it would start MendKit.
$ErrorActionPreference = 'Stop'
$script = (Resolve-Path (Join-Path $PSScriptRoot '..\..\website\win')).Path

# Windows PowerShell reads a downloaded script without a character set, so anything but plain ASCII is garbled.
$bytes = [IO.File]::ReadAllBytes($script)
foreach ($b in $bytes) { if ($b -gt 127) { throw 'website/win must be plain ASCII.' } }

$dir = Join-Path $env:LOCALAPPDATA 'MendKit\Portable'
Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
$env:MENDKIT_LAUNCH_TEST = '1'

function Run([string]$shell, [string]$file) {
    $out = & $shell -NoProfile -NonInteractive -Command "Get-Content -Raw -LiteralPath '$file' | Invoke-Expression" 2>&1 | Out-String
    Write-Host "---- $shell $file"
    Write-Host $out
    return $out
}
function Expect([string]$out, [string]$pattern, [string]$what) {
    if ($out -notmatch $pattern) { throw "Launcher check failed: $what" }
}

# 1. The real download, checked against the fingerprint in the live version.json.
$o = Run 'powershell.exe' $script
Expect $o 'matches the published fingerprint' 'the first run did not download and check MendKit'
Expect $o 'Test run' 'the first run did not stop before starting MendKit'
$exe = Get-ChildItem -LiteralPath $dir -Filter 'MendKit-Portable-*.exe' | Select-Object -First 1
if (-not $exe) { throw 'Launcher check failed: no checked copy was kept' }
if (Get-ChildItem -LiteralPath $dir -Filter '*.part') { throw 'Launcher check failed: a partial download was left behind' }

# 2. The checked copy is reused, in PowerShell 7 this time.
$o = Run 'pwsh' $script
Expect $o 'already downloaded and checked' 'the second run downloaded again instead of using the checked copy'

# 3. A damaged copy is downloaded again, not started.
[IO.File]::AppendAllText($exe.FullName, 'x')
$o = Run 'powershell.exe' $script
Expect $o 'matches the published fingerprint' 'a damaged copy was not replaced'

# 4. A download that does not match its fingerprint is deleted and never started (a local stand-in for the bucket).
$fake = Join-Path $env:RUNNER_TEMP 'fake-bucket'
New-Item -ItemType Directory -Force -Path $fake | Out-Null
Set-Content -LiteralPath (Join-Path $fake 'MendKit-Portable-9.9.9.exe') -Value 'not the real program' -NoNewline
function Write-Info($name, $sha) {
    $json = @{ version = '9.9.9'; files = @{ portable = @{ name = $name; size = 20; sha256 = $sha } } } | ConvertTo-Json -Depth 4
    Set-Content -LiteralPath (Join-Path $fake 'version.json') -Value $json -NoNewline
}
Write-Info 'MendKit-Portable-9.9.9.exe' ('0' * 64)
$server = Start-Process python -ArgumentList '-m', 'http.server', '8765', '--bind', '127.0.0.1' -WorkingDirectory $fake -PassThru -WindowStyle Hidden
try {
    Start-Sleep -Seconds 3
    $copy = Join-Path $env:RUNNER_TEMP 'win-local.ps1'
    (Get-Content -Raw -LiteralPath $script) -replace 'https://pub-a4ba3af629e94c87a8e9aec1b8e48df7\.r2\.dev', 'http://127.0.0.1:8765' |
        Set-Content -LiteralPath $copy -NoNewline -Encoding ascii
    $o = Run 'powershell.exe' $copy
    Expect $o 'did not match its published fingerprint' 'a download that does not match its fingerprint was not refused'
    if (Get-ChildItem -LiteralPath $dir -Filter 'MendKit-Portable-9.9.9*') { throw 'Launcher check failed: the refused download was left behind' }
    if (-not (Test-Path -LiteralPath $exe.FullName)) { throw 'Launcher check failed: a refused download removed the good copy' }

    # 5. Download details that point anywhere unexpected are refused before anything is downloaded.
    Write-Info '..\..\Startup\x.exe' ('0' * 64)
    $o = Run 'pwsh' $copy
    Expect $o 'looks wrong' 'an unexpected file name was not refused'
    Write-Info 'MendKit-Portable-9.9.9.exe' $null
    $o = Run 'powershell.exe' $copy
    Expect $o 'incomplete' 'download details without a fingerprint were not refused'
} finally {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}
Write-Host 'Launcher checks passed.'
