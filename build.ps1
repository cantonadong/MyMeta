# Builds the web UI, embeds it into the release exe and copies MyMeta.exe to the project root.
# Rust uses the x86_64-pc-windows-gnullvm toolchain with llvm-mingw (rust-toolchain.toml, .cargo/config.toml); no Visual Studio C++ tools needed.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$mingw = if ($env:MYMETA_LLVM_MINGW) { $env:MYMETA_LLVM_MINGW } else { 'D:\Program\llvm-mingw' }
if (-not (Test-Path "$mingw\bin\x86_64-w64-mingw32-clang.exe")) { throw "llvm-mingw not found at $mingw (set MYMETA_LLVM_MINGW)." }
$env:PATH = "$mingw\bin;$env:PATH"
$env:CC_x86_64_pc_windows_gnullvm = 'x86_64-w64-mingw32-clang'
$env:AR_x86_64_pc_windows_gnullvm = 'x86_64-w64-mingw32-llvm-ar'
Push-Location web
try {
    if (-not (Test-Path node_modules)) { npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' } }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw 'Web build failed.' }
} finally { Pop-Location }
cargo build --release --locked
if ($LASTEXITCODE -ne 0) { throw 'Release build failed.' }
Get-Process -Name MyMeta -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 300
Copy-Item -LiteralPath 'target/release/MyMeta.exe' -Destination 'MyMeta.exe' -Force
Get-Item -LiteralPath 'MyMeta.exe' | Select-Object FullName, Length, LastWriteTime
