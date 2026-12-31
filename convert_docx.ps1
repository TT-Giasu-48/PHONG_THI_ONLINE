<#
.SYNOPSIS
  Chuyển đổi hàng loạt file đề thi .docx chứa công thức MathType (.wmf / .emf)
  sang định dạng có hình ảnh PNG/JPG chuẩn web trước khi nạp vào Phòng Thi Online.
.DESCRIPTION
  - Ưu tiên dùng Microsoft Word COM (nếu máy cài Office trên Windows):
    xuất ra HTML Lọc (Filtered HTML -> ảnh PNG/JPG sắc nét) và/hoặc tạo bản sao .docx mới.
  - Tự động fallback sang LibreOffice (soffice.exe) nếu máy không cài Microsoft Word.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\convert_docx.ps1 -InputPath "D:\DeThi\VatLi12.docx"
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$InputPath,
  [string]$OutDir = ""
)

if (-not (Test-Path $InputPath -PathType Leaf)) {
  Write-Host "[LỖI] Không tìm thấy file: $InputPath" -ForegroundColor Red
  exit 1
}

$FullInput = (Resolve-Path $InputPath).Path
$BaseName = [System.IO.Path]::GetFileNameWithoutExtension($FullInput)
if (-not $OutDir) {
  $OutDir = Join-Path (Split-Path -Parent $FullInput) ($BaseName + "_web_png")
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$HtmlOut = Join-Path $OutDir ($BaseName + ".htm")
$DocxOut = Join-Path $OutDir ($BaseName + "_png.docx")

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  CHUYỂN ĐỔI .DOCX (.WMF/.EMF -> PNG) CHO PHÒNG THI ONLINE" -ForegroundColor Green
Write-Host "  File gốc : $FullInput"
Write-Host "  Thư mục  : $OutDir"
Write-Host "============================================================" -ForegroundColor Cyan

# CÁCH 1: Dùng Microsoft Word COM (ưu tiên trên Windows)
$WordUsed = $false
try {
  $Word = New-Object -ComObject Word.Application
  $Word.Visible = $false
  $Word.DisplayAlerts = 0

  Write-Host "[1/2] Đang mở file bằng Microsoft Word COM và xuất ảnh PNG..." -ForegroundColor Yellow
  $Doc = $Word.Documents.Open($FullInput, $false, $true)
  # wdFormatFilteredHTML = 10 -> Word tự động xuất mọi .wmf/.emf thành .png/.jpg trong thư mục *_files
  $Doc.SaveAs([ref]$HtmlOut, [ref]10)
  $Doc.Close($false)

  # Bước 2: Mở lại bản HTML vừa xuất và lưu lại thành .docx mới chứa ảnh PNG thay cho .wmf/.emf!
  Write-Host "[2/2] Đang đóng gói lại file .docx mới với ảnh PNG chuẩn web..." -ForegroundColor Yellow
  $DocHtml = $Word.Documents.Open($HtmlOut, $false, $true)
  # wdFormatXMLDocument = 12
  $DocHtml.SaveAs([ref]$DocxOut, [ref]12)
  $DocHtml.Close($false)

  $Word.Quit()
  [System.Runtime.Interopservices.Marshal]::ReleaseComObject($Word) | Out-Null
  $WordUsed = $true

  Write-Host "[THÀNH CÔNG] Đã tạo file .docx chuẩn PNG tại:" -ForegroundColor Green
  Write-Host "  $DocxOut" -ForegroundColor White
  Write-Host "  (Kèm bản HTML & thư mục ảnh PNG tại: $OutDir)" -ForegroundColor Gray
} catch {
  Write-Host "[Thông báo] Không gọi được Microsoft Word COM ($($_.Exception.Message)). Thử LibreOffice..." -ForegroundColor DarkYellow
}

# CÁCH 2: Fallback sang LibreOffice (soffice.exe)
if (-not $WordUsed) {
  $Soffice = @(
    "C:\Program Files\LibreOffice\program\soffice.exe",
    "C:\Program Files (x86)\LibreOffice\program\soffice.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1

  if (-not $Soffice) {
    $Cmd = Get-Command soffice -ErrorAction SilentlyContinue
    if ($Cmd) { $Soffice = $Cmd.Source }
  }

  if ($Soffice) {
    Write-Host "[LibreOffice] Đang chuyển .docx -> HTML (tự giải mã WMF/EMF sang PNG)..." -ForegroundColor Yellow
    & $Soffice --headless --convert-to "html:XHTML Writer File:UTF8" --outdir $OutDir $FullInput
    Write-Host "[THÀNH CÔNG] Đã xuất HTML + ảnh PNG tại: $OutDir" -ForegroundColor Green
    Write-Host "Gợi ý: Mở file .html trong Word rồi Save As .docx để nạp lại vào Phòng Thi Online." -ForegroundColor Gray
  } else {
    Write-Host "[HƯỚNG DẪN THỦ CÔNG]" -ForegroundColor Yellow
    Write-Host "Máy chưa có Word COM hoặc LibreOffice trong PATH. Bạn có thể làm 2 bước nhanh trong Word:"
    Write-Host "  1. Mở file .docx trong Word -> File -> Save As -> chọn 'Web Page, Filtered (*.htm)'."
    Write-Host "  2. Mở file .htm vừa lưu bằng Word -> Save As -> chọn 'Word Document (*.docx)' rồi nạp vào Phòng Thi Online."
    exit 2
  }
}
