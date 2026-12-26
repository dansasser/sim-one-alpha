param([Parameter(Mandatory = $true)][string] $Directory)
$ErrorActionPreference = 'Stop'
$pin = '3eca54c859bb0b4de4f381ce4ccb8cc271a1182d'
if (Test-Path -LiteralPath $Directory) { throw 'Choose a new, empty staging path.' }
function Invoke-BuildStep {
    param([string] $Program, [string[]] $Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE" }
}
$env:NX_DAEMON = 'false'
$env:NX_NO_CLOUD = 'true'
$env:NX_TUI = 'false'
$env:HUSKY = '0'
$env:CI = 'true'
Invoke-BuildStep git @('clone','-c','core.autocrlf=false','--no-checkout','https://github.com/Soverius-AI/pi-kit.git',$Directory)
Push-Location -LiteralPath $Directory
try {
    Invoke-BuildStep git @('checkout','--detach',$pin)
    if ((git rev-parse HEAD) -ne $pin) { throw 'Unexpected Pi Kit revision.' }
    Invoke-BuildStep git @('apply','--check',"$PSScriptRoot\desktop.patch")
    Invoke-BuildStep git @('apply',"$PSScriptRoot\desktop.patch")
    Copy-Item -LiteralPath "$PSScriptRoot\sim-one-engine.ts" -Destination apps/backend/src/agui/engines/
    if ((pnpm.cmd --version) -ne '11.28.11') { throw 'Use the pnpm version pinned by Pi Kit.' }
    Invoke-BuildStep pnpm.cmd @('install','--frozen-lockfile')
    Invoke-BuildStep node @('node_modules/electron/install.js')
    Invoke-BuildStep node @("$PSScriptRoot\brand.mjs",$PWD.Path)
    Invoke-BuildStep .\node_modules\.bin\nx.cmd @('run-many','-t','build','-p','desktop','backend','renderer','-c','production','--parallel=3','--output-style=static')
    Invoke-BuildStep node @("$PSScriptRoot\preview\check-brand.mjs",$PWD.Path)
    if ((Get-FileHash apps/desktop/build/icon.png).Hash -ne (Get-FileHash dist/apps/desktop/icon.png).Hash) {
        throw 'Desktop icon does not match the Gorombo build input.'
    }
} finally {
    Pop-Location
}
