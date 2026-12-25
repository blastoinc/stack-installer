# Installs the finished package and checks the signature of every program in it.
$ErrorActionPreference = 'Stop'
$installer = Get-Item dist/*.exe
if (@($installer).Count -ne 1) { throw 'Expected exactly one installer.' }
$target = Join-Path $env:RUNNER_TEMP 'blasto-signed'
Start-Process $installer.FullName -ArgumentList '/S', "/D=$target" -Wait
$files = @($installer) + @(Get-ChildItem $target -Recurse -File | Where-Object Extension -in '.exe', '.dll', '.node')
foreach ($file in $files) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
  if ($signature.Status -ne 'Valid') { throw "$($file.Name) has no valid signature: $($signature.Status)" }
}
$own = @($installer) + @(Get-ChildItem $target -Recurse -File | Where-Object Extension -eq '.exe')
foreach ($file in $own) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
  if ($signature.Status -ne 'Valid') { throw "$($file.Name) has no valid signature: $($signature.Status)" }
  $name = $signature.SignerCertificate.GetNameInfo('SimpleName', $false)
  if (!$signature.TimeStamperCertificate) { throw "$($file.Name) has no timestamp." }
  if ([string]::IsNullOrWhiteSpace($name)) { throw "$($file.Name) has an empty publisher." }
  if ($env:AZURE_SIGNER_NAME -and $name -cne $env:AZURE_SIGNER_NAME) {
    throw "$($file.Name) was signed under another name than AZURE_SIGNER_NAME."
  }
}
"Checked $($files.Count) signatures."
