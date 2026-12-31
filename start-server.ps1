<#
.SYNOPSIS
  Chạy nhanh Phòng Thi Online Độc Lập bằng máy chủ HTTP tĩnh viết thuần PowerShell (không cần Node.js hay Python).
.EXAMPLE
  .\start-server.ps1
  .\start-server.ps1 -Port 8888
#>
param(
  [int]$Port = 8080,
  [switch]$NoBrowser
)

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Prefix = "http://localhost:$Port/"

$MimeTypes = @{
  ".html" = "text/html; charset=utf-8"
  ".css"  = "text/css; charset=utf-8"
  ".js"   = "application/javascript; charset=utf-8"
  ".json" = "application/json; charset=utf-8"
  ".svg"  = "image/svg+xml"
  ".png"  = "image/png"
  ".jpg"  = "image/jpeg"
  ".jpeg" = "image/jpeg"
  ".ico"  = "image/x-icon"
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add($Prefix)

try {
  $Listener.Start()
} catch {
  Write-Host "[LỖI] Không mở được cổng $Port (có thể đang bị chiếm). Thử chạy: .\start-server.ps1 -Port 8888" -ForegroundColor Red
  exit 1
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  PHÒNG THI ONLINE ĐỘC LẬP — THPT PHẠM VĂN ĐỒNG (CV 7991)" -ForegroundColor Green
Write-Host "  Đang chạy tại: $Prefix" -ForegroundColor Yellow
Write-Host "  Thư mục gốc : $Root"
Write-Host "  Nhấn Ctrl + C để dừng máy chủ."
Write-Host "============================================================" -ForegroundColor Cyan

if (-not $NoBrowser) {
  Start-Process $Prefix
}

try {
  while ($Listener.IsListening) {
    $Context = $Listener.GetContext()
    $ReqPath = [System.Uri]::UnescapeDataString($Context.Request.Url.AbsolutePath)
    if ($ReqPath -eq "/") { $ReqPath = "/index.html" }

    $SafeRel = $ReqPath.TrimStart("/").Replace("/", "\")
    $FilePath = Join-Path $Root $SafeRel

    if ((Test-Path $FilePath -PathType Leaf) -and ($FilePath.StartsWith($Root))) {
      $Ext = [System.IO.Path]::GetExtension($FilePath).ToLower()
      $ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { "application/octet-stream" }
      $Bytes = [System.IO.File]::ReadAllBytes($FilePath)
      $Context.Response.StatusCode = 200
      $Context.Response.ContentType = $ContentType
      $Context.Response.ContentLength64 = $Bytes.Length
      $Context.Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
    } else {
      $Context.Response.StatusCode = 404
      $Msg = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found: $ReqPath")
      $Context.Response.OutputStream.Write($Msg, 0, $Msg.Length)
    }
    $Context.Response.OutputStream.Close()
  }
} finally {
  $Listener.Stop()
  $Listener.Close()
}
