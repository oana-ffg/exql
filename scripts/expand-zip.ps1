# Expand-Archive comes from whichever Archive module PSModulePath finds first. Windows PowerShell started
# from PowerShell 7 (as npm scripts are on GitHub's runners) can load PowerShell 7's module, which fails
# there, so extraction uses the .NET API both editions share.
param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$DestinationPath
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
# .NET resolves relative paths against the process directory, not the PowerShell location.
$paths = $ExecutionContext.SessionState.Path
[System.IO.Compression.ZipFile]::ExtractToDirectory(
    $paths.GetUnresolvedProviderPathFromPSPath($Path),
    $paths.GetUnresolvedProviderPathFromPSPath($DestinationPath))
