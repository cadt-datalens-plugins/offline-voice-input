# Builds a Windows x64 plugin ZIP with the local runtime and verified models.
# Run from any directory with CMake 3.24+ and VS 2022 C++ Build Tools available.
[CmdletBinding()]
param(
    [string] $CMakePath = 'cmake.exe',
    [string] $ModelPath = '',
    [string] $VadPath = '',
    [string] $WhisperArchive = '',
    [string] $OutputDir = ''
)
$ErrorActionPreference = 'Stop'

$repo = $PSScriptRoot
if (!(Test-Path -LiteralPath (Join-Path $repo 'LICENSE'))) {
    $repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..')).Path
}
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$name = "offline-voice-input-$($manifest.version)-windows-x64"
if (!$OutputDir) { $OutputDir = Join-Path $repo 'build\bin\plugins' }
$output = (New-Item -ItemType Directory -Path $OutputDir -Force).FullName
$zipPath = Join-Path $output "$name.zip"
if (Test-Path -LiteralPath $zipPath) { throw "Output already exists: $zipPath" }

$buildDir = Join-Path $repo ".cadt\tmp\$name"
function Get-PinnedModel([string] $Path, [string] $Name, [string] $Url, [string] $Hash) {
    if (!$Path) {
        New-Item -ItemType Directory -Path $buildDir -Force | Out-Null
        $Path = Join-Path $buildDir $Name
        if (!(Test-Path -LiteralPath $Path)) {
            $download = "$Path.download"
            & curl.exe --fail --location --retry 1 --max-time 180 $Url --output $download
            if ($LASTEXITCODE -ne 0) { throw "Download failed for $Name. Use -ModelPath or -VadPath to supply a local copy." }
            if ((Get-FileHash -LiteralPath $download).Hash -ne $Hash) { throw "Downloaded model SHA-256 mismatch: $Name" }
            Move-Item -LiteralPath $download -Destination $Path
        }
    }
    if ((Get-FileHash -LiteralPath $Path).Hash -ne $Hash) { throw "Model SHA-256 mismatch: $Path" }
    return (Resolve-Path -LiteralPath $Path).Path
}
$modelName = 'ggml-base-q5_1.bin'
$modelURL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$modelName"
$ModelPath = Get-PinnedModel $ModelPath $modelName $modelURL '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'
$vadName = 'ggml-silero-v6.2.0.bin'
$vadURL = "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/$vadName"
$VadPath = Get-PinnedModel $VadPath $vadName $vadURL '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987'

$configure = @('-S', (Join-Path $PSScriptRoot 'engine'), '-B', $buildDir, '-G', 'Visual Studio 17 2022', '-A', 'x64')
if ($WhisperArchive) { $configure += "-DWHISPER_ARCHIVE=$((Resolve-Path -LiteralPath $WhisperArchive).Path)" }
& $CMakePath @configure
if ($LASTEXITCODE -ne 0) { throw 'CMake configuration failed.' }
& $CMakePath --build $buildDir --config Release --target cadt-voice --parallel 4
if ($LASTEXITCODE -ne 0) { throw 'Voice engine build failed.' }

$files = [ordered]@{
    'plugin.json' = Join-Path $PSScriptRoot 'plugin.json'
    'main.js' = Join-Path $PSScriptRoot 'main.js'
    'README.md' = Join-Path $PSScriptRoot 'README.md'
    'LICENSE' = Join-Path $repo 'LICENSE'
    'licenses/whisper-cpp-LICENSE.txt' = Join-Path $buildDir 'whisper-cpp-LICENSE.txt'
    'licenses/THIRD-PARTY-LICENSES.txt' = Join-Path $PSScriptRoot 'engine\THIRD-PARTY-LICENSES.txt'
    "models/$modelName" = $ModelPath
    "models/$vadName" = $VadPath
}
$runtimeFiles = @('cadt-voice.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu-x64.dll', 'ggml-cpu-haswell.dll')
foreach ($file in $runtimeFiles) {
    $files["runtime/$file"] = Join-Path $buildDir "bin\Release\$file"
}
[long] $size = 0
foreach ($file in $files.Values) { $size += (Get-Item -LiteralPath $file).Length }
if ($size -gt 64MB) { throw "Uncompressed payload exceeds the 64 MiB plugin limit: $size bytes." }

# File entries only. The importer requires forward-slash ZIP paths with no empty segment.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$partial = "$zipPath.$([guid]::NewGuid().ToString('N')).tmp"
$zip = [System.IO.Compression.ZipFile]::Open($partial, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($entry in $files.GetEnumerator()) {
        [void] [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $entry.Value, $entry.Key, [System.IO.Compression.CompressionLevel]::Optimal)
    }
} finally {
    $zip.Dispose()
}
Move-Item -LiteralPath $partial -Destination $zipPath
$digest = (Get-FileHash -LiteralPath $zipPath).Hash.ToLowerInvariant()
"$digest  $name.zip" | Set-Content -LiteralPath "$zipPath.sha256" -Encoding ASCII
Get-Item -LiteralPath $zipPath | Select-Object FullName, Length
