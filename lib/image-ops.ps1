param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][int]$X,
  [Parameter(Mandatory = $true)][int]$Y,
  [Parameter(Mandatory = $true)][int]$Width,
  [Parameter(Mandatory = $true)][int]$Height,
  [Parameter(Mandatory = $true)][int]$OutWidth,
  [Parameter(Mandatory = $true)][int]$OutHeight
)

try {
  Add-Type -AssemblyName System.Drawing
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  $stream = New-Object System.IO.MemoryStream -ArgumentList (,$bytes)
  $image = [System.Drawing.Image]::FromStream($stream)
  try {
    $bitmap = New-Object System.Drawing.Bitmap($OutWidth, $OutHeight, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try {
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
      try {
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $source = New-Object System.Drawing.Rectangle($X, $Y, $Width, $Height)
        $target = New-Object System.Drawing.Rectangle(0, 0, $OutWidth, $OutHeight)
        $graphics.DrawImage($image, $target, $source, [System.Drawing.GraphicsUnit]::Pixel)
      }
      finally {
        $graphics.Dispose()
      }
      $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally {
      $bitmap.Dispose()
    }
  }
  finally {
    $image.Dispose()
    $stream.Dispose()
  }
}
catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
