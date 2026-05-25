$paths = @(
  ".wwebjs_auth",
  ".wwebjs_cache"
)

foreach ($path in $paths) {
  if (Test-Path -LiteralPath $path) {
    Remove-Item -LiteralPath $path -Recurse -Force
    Write-Host "Removed $path"
  } else {
    Write-Host "Not found $path"
  }
}

Write-Host "Session reset complete. Run npm start and scan the QR code again."
