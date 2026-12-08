# Signs files with Microsoft Artifact Signing, as the release's signer (the workflow's
# ARTIFACT_SIGNING_* variables, the Azure CLI's login from azure/login), and fails unless each
# signature then holds. The release workflow runs it for the app's folder and Inno Setup for the
# installer and its uninstaller (ISCC's /S sign tool, switch.iss's SignTool):
#
#   pwsh -NoProfile -File sign.ps1 <file> [<file> ...]
#
# Needs the ArtifactSigning module (PSGallery), which the workflow installs.
param([Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Files)
$ErrorActionPreference = 'Stop'

$params = @{
  Endpoint                            = $env:ARTIFACT_SIGNING_ENDPOINT
  CodeSigningAccountName              = $env:ARTIFACT_SIGNING_ACCOUNT
  CertificateProfileName              = $env:ARTIFACT_SIGNING_PROFILE
  Files                               = ($Files -join ',')
  FileDigest                          = 'SHA256'
  TimestampRfc3161                    = 'http://timestamp.acs.microsoft.com'
  TimestampDigest                     = 'SHA256'
  # The Azure CLI's login only: the CI app holds no other credential.
  ExcludeEnvironmentCredential        = $true
  ExcludeWorkloadIdentityCredential   = $true
  ExcludeManagedIdentityCredential    = $true
  ExcludeSharedTokenCacheCredential   = $true
  ExcludeVisualStudioCredential       = $true
  ExcludeVisualStudioCodeCredential   = $true
  ExcludeAzureCliCredential           = $false
  ExcludeAzurePowerShellCredential    = $true
  ExcludeAzureDeveloperCliCredential  = $true
  ExcludeInteractiveBrowserCredential = $true
}
foreach ($k in 'Endpoint', 'CodeSigningAccountName', 'CertificateProfileName') {
  if ([string]::IsNullOrWhiteSpace($params[$k])) { throw "signing needs $k (the ARTIFACT_SIGNING_* variables)" }
}
Import-Module ArtifactSigning
Invoke-ArtifactSigning @params

foreach ($f in $Files) {
  $s = Get-AuthenticodeSignature -LiteralPath $f
  if ($s.Status -ne 'Valid') { throw "$f isn't signed ($($s.Status))" }
  Write-Host "signed: $f ($($s.SignerCertificate.Subject))"
}
