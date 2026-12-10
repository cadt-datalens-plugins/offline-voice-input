# Builds a Windows x64 plugin ZIP with the local runtime and a verified model.
# Run from any directory with CMake 3.24+ and VS 2022 C++ Build Tools available.
[CmdletBinding()]
param(
    [string] $CMakePath = 'cmake.exe',
    [string] $ModelPath = '',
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
$modelName = 'ggml-base-q5_1.bin'
$modelHash = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'
if (!$ModelPath) {
    New-Item -ItemType Directory -Path $buildDir -Force | Out-Null
    $ModelPath = Join-Path $buildDir $modelName
    if (!(Test-Path -LiteralPath $ModelPath)) {
        $download = "$ModelPath.download"
        $url = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$modelName"
        & curl.exe --fail --location --retry 1 --max-time 180 $url --output $download
        if ($LASTEXITCODE -ne 0) { throw 'Model download failed. Supply -ModelPath with a local copy.' }
        if ((Get-FileHash -LiteralPath $download).Hash -ne $modelHash) { throw 'Downloaded model SHA-256 mismatch.' }
        Move-Item -LiteralPath $download -Destination $ModelPath
    }
}
if ((Get-FileHash -LiteralPath $ModelPath).Hash -ne $modelHash) { throw "Model SHA-256 mismatch: $ModelPath" }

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
    'runtime/cadt-voice.exe' = Join-Path $buildDir 'bin\Release\cadt-voice.exe'
    "models/$modelName" = (Resolve-Path -LiteralPath $ModelPath).Path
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
