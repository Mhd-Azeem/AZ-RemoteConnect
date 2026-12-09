param([Parameter(Mandatory=$true)][string]$RelayUrl)
$ErrorActionPreference = 'Stop'
$endpoint = [uri]$RelayUrl
if ($endpoint.Scheme -ne 'wss' -or $endpoint.IsLoopback -or $endpoint.AbsolutePath -ne '/') {
    throw 'Use a deployed wss:// hostname without a path.'
}
python branding/build_icons.py
if ($LASTEXITCODE -ne 0) { throw 'Icon generation failed' }
dotnet publish windows/AZRemoteConnect.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true "-p:RelayEndpoint=$($endpoint.AbsoluteUri)" -o publish/internet
if ($LASTEXITCODE -ne 0) { throw 'Windows publish failed' }
Write-Host 'Copy publish/internet/AZRemoteConnect.exe to both PCs. The relay address is embedded.'
