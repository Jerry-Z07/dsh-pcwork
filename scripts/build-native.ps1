[CmdletBinding()]
param(
  [string] $OutDir = "native/out",
  [switch] $ForceProjection
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Invoke-Native {
  param(
    [string] $FilePath,
    [string[]] $Arguments
  )
  Write-Host "> $FilePath $($Arguments -join ' ')"
  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed with exit code $LASTEXITCODE`: $FilePath"
  }
}

function Resolve-VisualStudio {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
  if (-not (Test-Path $vswhere)) {
    throw "vswhere.exe not found. Install Visual Studio 2017 or later, or download vswhere from https://github.com/microsoft/vswhere/releases."
  }
  $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if (-not $installPath) {
    throw "No Visual Studio installation with the C++ desktop workload was found."
  }
  return $installPath.Trim()
}

function Import-VsEnvironment {
  param([string] $VsInstall)
  $devCmd = Join-Path $VsInstall "Common7\Tools\VsDevCmd.bat"
  if (-not (Test-Path $devCmd)) {
    throw "VsDevCmd.bat not found: $devCmd"
  }
  $lines = & cmd.exe /d /c "call `"$devCmd`" -arch=x64 -host_arch=x64 >nul && set"
  foreach ($line in $lines) {
    if ($line -match '^([^=]+)=(.*)$') {
      $name = $matches[1]
      if (-not $name.StartsWith("=")) {
        [Environment]::SetEnvironmentVariable($name, $matches[2], "Process")
      }
    }
  }
}

function Get-RequiredPath {
  param([string] $Path, [string] $Hint)
  if (-not (Test-Path $Path)) {
    throw "Not found: $Path. $Hint"
  }
  return $Path
}

$vsInstall = Resolve-VisualStudio
Import-VsEnvironment $vsInstall

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
  throw "cl.exe is not available in the Visual Studio developer environment. Check that the C++ desktop workload is installed."
}
if (-not (Get-Command cppwinrt.exe -ErrorAction SilentlyContinue)) {
  throw "cppwinrt.exe is not available in the Visual Studio developer environment. Check that the Windows SDK is installed."
}

if (-not [System.IO.Path]::IsPathRooted($OutDir)) {
  $OutDir = Join-Path $repoRoot $OutDir
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$projectionDir = Join-Path $repoRoot "native/winrt/generated"
if ($ForceProjection -or -not (Test-Path $projectionDir)) {
  New-Item -ItemType Directory -Force -Path $projectionDir | Out-Null
  Invoke-Native "cppwinrt.exe" @("-input", "sdk", "-output", $projectionDir)
}

$frameworkDir = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
$csc = Get-RequiredPath (Join-Path $frameworkDir "csc.exe") "Install .NET Framework 4.x."
$wpfDir = Join-Path $frameworkDir "WPF"
$uiaClient = Get-RequiredPath (Join-Path $wpfDir "UIAutomationClient.dll") "Install the .NET Framework 4.x WPF assemblies."
$uiaTypes = Get-RequiredPath (Join-Path $wpfDir "UIAutomationTypes.dll") "Install the .NET Framework 4.x WPF assemblies."
$windowsBase = Get-RequiredPath (Join-Path $wpfDir "WindowsBase.dll") "Install the .NET Framework 4.x WPF assemblies."

$sdkVersion = $env:WindowsSDKVersion.TrimEnd("\")
$winmd = Get-RequiredPath (Join-Path $env:WindowsSdkDir "UnionMetadata\$sdkVersion\Windows.winmd") "Install the Windows SDK."
$winRuntime = Get-RequiredPath (Join-Path $frameworkDir "System.Runtime.WindowsRuntime.dll") "Install .NET Framework 4.x."
$facadesDir = Join-Path ${env:ProgramFiles(x86)} "Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7.2\Facades"
$facadeRuntime = Get-RequiredPath (Join-Path $facadesDir "System.Runtime.dll") "Install the .NET Framework 4.7.2 targeting pack."
$facadeInterop = Get-RequiredPath (Join-Path $facadesDir "System.Runtime.InteropServices.WindowsRuntime.dll") "Install the .NET Framework 4.7.2 targeting pack."

$sidecar = Join-Path $OutDir "pcwork-sidecar.exe"
$helper = Join-Path $OutDir "pcwork-helper.exe"
$launch = Join-Path $OutDir "pcwork-launch.exe"
$sessionCtl = Join-Path $OutDir "pcwork-session-ctl.exe"
$desktop = Join-Path $OutDir "pcwork-desktop.exe"

# 指针主题资源按固定文件名嵌入两个原生程序；目录为空时用代码里的占位图
$pointerAssets = @("agent-idle", "agent-drag", "agent-busy", "marker-idle", "marker-drag", "marker-busy",
    "agent-idle-glow", "marker-idle-glow")
$pointerResources = @()
foreach ($name in $pointerAssets)
{
    $path = Join-Path $repoRoot "assets\agent-pointer\$name.png"
    if (Test-Path $path)
    {
        $pointerResources += "/resource:$path,pcwork.pointer.$name.png"
    }
}

# 主桌面 marker 的忙状态动效只嵌进 desktop；helper 的 Agent 指针保持静态帧
$markerFrameResources = @()
$frameSource = Join-Path $repoRoot "assets\agent-pointer\render.mjs"
$frameApng = Join-Path $repoRoot "assets\agent-pointer\marker-busy.apng"
if ((Test-Path $frameSource) -and (Test-Path $frameApng))
{
    $frameDir = Join-Path $OutDir "pointer-frames"
    Invoke-Native node @("scripts\pointer-frames.mjs", $frameDir)
    Get-ChildItem $frameDir -Filter "marker-busy-*.png" | Sort-Object Name | ForEach-Object {
        $markerFrameResources += "/resource:$($_.FullName),pcwork.pointer.$($_.BaseName).png"
    }
}

Invoke-Native $csc @(
  "/nologo", "/target:winexe", "/out:$sidecar",
  "native\sidecar\Sidecar.cs", "native\sidecar\Sidecar.Diagnostics.cs", "native\sidecar\Sidecar.Rdp.cs",
  "native\sidecar\Sidecar.Session.cs", "native\common\Json.cs", "native\common\Token.cs",
  "/r:System.Drawing.dll", "/r:System.Security.dll"
)

Invoke-Native $csc (@(
  "/nologo", "/target:winexe", "/out:$helper",
  "native\helper\Helper.cs", "native\helper\Helper.Exec.cs", "native\helper\Helper.Input.cs",
  "native\helper\Helper.SecureDesktop.cs", "native\helper\Helper.Shot.cs", "native\helper\Helper.Http.cs", "native\helper\Helper.Ui.cs", "native\helper\Helper.Clipboard.cs", "native\helper\Badge.cs", "native\common\Json.cs",
  "native\common\OverlayNative.cs", "native\common\OverlayWindow.cs",
  "native\common\PointerTheme.cs", "native\common\PointerOverlay.cs",
  "/r:System.Drawing.dll",
  "/r:$uiaClient", "/r:$uiaTypes", "/r:$windowsBase"
) + $pointerResources)

Invoke-Native $csc @(
  "/nologo", "/target:exe", "/out:$launch",
  "native\launch\Launch.cs", "native\launch\Launch.Install.cs", "native\launch\Launch.Service.cs",
  "native\launch\Launch.SecureDesktop.cs", "native\launch\Launch.SpawnToken.cs", "native\launch\Launch.Pipe.cs",
  "/r:System.Security.dll"
)

Invoke-Native $csc @(
  "/nologo", "/target:exe", "/out:$sessionCtl",
  "native\session\SessionCtl.cs", "native\common\Token.cs"
)

Invoke-Native $csc (@(
  "/nologo", "/target:exe", "/langversion:5", "/out:$desktop",
  "/r:System.dll", "/r:System.Core.dll", "/r:System.Drawing.dll",
  "/r:$uiaClient", "/r:$uiaTypes", "/r:$windowsBase",
  "/r:$winmd", "/r:$winRuntime",
  "/r:$facadeRuntime", "/r:$facadeInterop",
  "native\desktop\Broker.cs", "native\desktop\Broker.Service.Capture.cs", "native\desktop\Broker.Service.Input.cs",
  "native\desktop\Broker.Service.Ui.cs", "native\desktop\Native.cs", "native\common\Json.cs", "native\desktop\Lanes.cs",
  "native\desktop\Capture.cs", "native\desktop\Pipe.cs", "native\desktop\Hud.cs",
  "native\common\OverlayNative.cs", "native\common\OverlayWindow.cs",
  "native\common\PointerTheme.cs", "native\common\PointerOverlay.cs"
) + $pointerResources + $markerFrameResources)

$clArgs = @(
  "/nologo", "/std:c++17", "/EHsc", "/O2", "/MT", "/utf-8",
  "/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS",
  "/I", "native\winrt\generated",
  "/I", "native\third_party\vpl\include",
  "/I", "native\third_party\amf\include"
)
$libs = @("windowsapp.lib", "d3d11.lib", "dxgi.lib", "user32.lib", "ole32.lib", "gdi32.lib", "mfplat.lib", "mfuuid.lib", "strmiids.lib")

Invoke-Native "cl.exe" ($clArgs + @(
  "native\capture\wgc_probe.cpp",
  "/Fo:$OutDir\wgc_probe.obj",
  "/Fe:$OutDir\wgc_probe.exe",
  "/link"
) + $libs)

Invoke-Native "cl.exe" ($clArgs + @(
  "native\viewer\viewer.cpp", "native\viewer\h264_decoder.cpp",
  "/Fo:$OutDir\",
  "/Fe:$OutDir\pcwork-viewer.exe",
  "/link", "/SUBSYSTEM:WINDOWS", "/ENTRY:wmainCRTStartup"
) + @("d3d11.lib", "dxgi.lib", "user32.lib", "gdi32.lib", "ole32.lib", "windowscodecs.lib", "mfplat.lib", "mfuuid.lib", "strmiids.lib"))

Invoke-Native "cl.exe" ($clArgs + @(
  "native\encode\stream_server.cpp", "native\encode\encoder_nvenc.cpp",
  "native\encode\encoder_vpl.cpp", "native\encode\encoder_amf.cpp", "native\encode\mft_encoder.cpp",
  "/Fo:$OutDir\",
  "/Fe:$OutDir\pcwork-stream.exe",
  "/link"
) + $libs)

Write-Host "Build complete: $OutDir"
Get-ChildItem $OutDir -Filter "pcwork-*.exe" | Select-Object Name, Length, LastWriteTime
