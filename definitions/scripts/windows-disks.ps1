# MendKit: every physical disk with its partitions, volumes, BitLocker state and health, as JSON.
# Read-only. Used by the SSD upgrade assistant, imaging and the install USB writer.
param([switch]$List)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
# Print UTF-8, so drive and volume names with accents or symbols reach MendKit intact.
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$bl = @{}
foreach ($v in @(Get-BitLockerVolume)) {
  if ($v.MountPoint -match '^[A-Za-z]:') { $bl[$v.MountPoint.Substring(0,1).ToUpper()] = @{ volumeStatus = [string]$v.VolumeStatus; protection = [string]$v.ProtectionStatus; lock = [string]$v.LockStatus } }
}
$pd = @{}
foreach ($p in @(Get-PhysicalDisk)) {
  $r = $p | Get-StorageReliabilityCounter
  $pd[[string]$p.DeviceId] = @{ media = [string]$p.MediaType; health = [string]$p.HealthStatus; status = (@($p.OperationalStatus) -join ', '); readErrorsUncorrected = $r.ReadErrorsUncorrected; wear = $r.Wear }
}
$out = foreach ($d in @(Get-Disk)) {
  $phys = $pd[[string]$d.Number]
  $parts = foreach ($p in @(Get-Partition -DiskNumber $d.Number)) {
    $v = $null
    if ($p.DriveLetter) { $v = Get-Volume -DriveLetter $p.DriveLetter }
    $letter = if ($p.DriveLetter) { [string]$p.DriveLetter } else { '' }
    [pscustomobject]@{
      number = $p.PartitionNumber; offset = $p.Offset; size = $p.Size; type = [string]$p.Type; gptType = [string]$p.GptType
      letter = $letter; fs = [string]$v.FileSystem; label = [string]$v.FileSystemLabel; volSize = $v.Size; remaining = $v.SizeRemaining
      bitlocker = $(if ($letter -and $bl.ContainsKey($letter.ToUpper())) { $bl[$letter.ToUpper()] } else { $null })
    }
  }
  [pscustomobject]@{
    number = $d.Number; name = $d.FriendlyName; serial = ([string]$d.SerialNumber).Trim(); size = $d.Size; bus = [string]$d.BusType
    style = [string]$d.PartitionStyle; system = [bool]$d.IsSystem; boot = [bool]$d.IsBoot; offline = [bool]$d.IsOffline; readOnly = [bool]$d.IsReadOnly
    media = $phys.media; health = $phys.health; status = $phys.status; readErrorsUncorrected = $phys.readErrorsUncorrected; wear = $phys.wear
    parts = @($parts)
  }
}
ConvertTo-Json -InputObject @($out) -Depth 6 -Compress
