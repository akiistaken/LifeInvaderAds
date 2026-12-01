# Builds LifeInvader.exe (loading screen + system tray launcher) in the project root.
# Uses the C# compiler that ships with Windows (.NET Framework 4.x); nothing to install.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$here = $PSScriptRoot
$root = (Resolve-Path (Join-Path $here '..\..')).Path
$obj = Join-Path $here 'obj'
$out = Join-Path $root 'LifeInvader.exe'
New-Item -ItemType Directory -Force -Path $obj | Out-Null

if (Get-Process -Name 'LifeInvader' -ErrorAction SilentlyContinue) {
    throw 'LifeInvader.exe is running. Right-click its tray icon, choose Quit, then build again.'
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'The .NET Framework 4 C# compiler (csc.exe) was not found.' }

# ---- icon: crop the rounded square out of web/public/icon-512.png and make its corners transparent
function New-Canvas([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.InterpolationMode = 'HighQualityBicubic'
    $g.PixelOffsetMode = 'HighQuality'
    $g.CompositingQuality = 'HighQuality'
    return @($bmp, $g)
}

function Get-RoundedPath([float]$x, [float]$y, [float]$size, [float]$radius) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $radius * 2
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $size - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $size - $d, $y + $size - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $size - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

$source = [System.Drawing.Bitmap]::FromFile((Join-Path $root 'web\public\icon-512.png'))
try {
    # Find the dark tile's edges along the middle row/column (background is light grey).
    $dark = { param($c) (($c.R + $c.G + $c.B) / 3) -lt 150 }
    $midY = [int]($source.Height / 2); $midX = [int]($source.Width / 2)
    $left = 0; while ($left -lt $midX -and -not (& $dark $source.GetPixel($left, $midY))) { $left++ }
    $right = $source.Width - 1; while ($right -gt $midX -and -not (& $dark $source.GetPixel($right, $midY))) { $right-- }
    $top = 0; while ($top -lt $midY -and -not (& $dark $source.GetPixel($midX, $top))) { $top++ }
    $bottom = $source.Height - 1; while ($bottom -gt $midY -and -not (& $dark $source.GetPixel($midX, $bottom))) { $bottom-- }
    $inset = 3
    $side = [Math]::Min($right - $left, $bottom - $top) - 2 * $inset
    $crop = New-Object System.Drawing.Rectangle ($left + $inset), ($top + $inset), $side, $side

    # Master 256px image, clipped to a rounded square with anti-aliased edges.
    $flat, $g = New-Canvas 256
    $g.DrawImage($source, (New-Object System.Drawing.Rectangle 0, 0, 256, 256), $crop, 'Pixel')
    $g.Dispose()
    $master, $g = New-Canvas 256
    $brush = New-Object System.Drawing.TextureBrush $flat
    $path = Get-RoundedPath 0 0 256 40
    $g.FillPath($brush, $path)
    $g.Dispose(); $brush.Dispose(); $path.Dispose(); $flat.Dispose()
} finally { $source.Dispose() }

$png = Join-Path $obj 'icon.png'
$master.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)

function Get-DibBytes($bmp) {
    $w = $bmp.Width; $h = $bmp.Height
    $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
    $data = $bmp.LockBits($rect, 'ReadOnly', [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $stride = $data.Stride
    $pixels = New-Object byte[] ($stride * $h)
    [Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
    $bmp.UnlockBits($data)
    $ms = New-Object IO.MemoryStream
    $bw = New-Object IO.BinaryWriter $ms
    $bw.Write([int]40); $bw.Write([int]$w); $bw.Write([int]($h * 2))
    $bw.Write([int16]1); $bw.Write([int16]32); $bw.Write([int]0); $bw.Write([int]($w * $h * 4))
    $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0)
    for ($y = $h - 1; $y -ge 0; $y--) { $bw.Write($pixels, $y * $stride, $w * 4) }
    $maskRow = [int]([Math]::Ceiling($w / 32.0) * 4)
    $bw.Write((New-Object byte[] ($maskRow * $h)))
    $bw.Flush()
    return , $ms.ToArray()
}

$sizes = 16, 20, 24, 32, 40, 48, 64, 256
$images = @()
foreach ($s in $sizes) {
    if ($s -eq 256) {
        $ms = New-Object IO.MemoryStream
        $master.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $images += , $ms.ToArray()
    } else {
        $bmp, $g = New-Canvas $s
        $g.DrawImage($master, 0, 0, $s, $s)
        $g.Dispose()
        $images += , (Get-DibBytes $bmp)
        $bmp.Dispose()
    }
}
$master.Dispose()

$ico = Join-Path $obj 'app.ico'
$fs = [IO.File]::Create($ico)
$bw = New-Object IO.BinaryWriter $fs
$bw.Write([int16]0); $bw.Write([int16]1); $bw.Write([int16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $dim = if ($sizes[$i] -ge 256) { 0 } else { $sizes[$i] }
    $bw.Write([byte]$dim); $bw.Write([byte]$dim); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([int16]1); $bw.Write([int16]32)
    $bw.Write([int]$images[$i].Length); $bw.Write([int]$offset)
    $offset += $images[$i].Length
}
foreach ($img in $images) { $bw.Write($img) }
$bw.Dispose()

# ---- compile
$src = Join-Path $here 'Launcher.cs'
$manifest = Join-Path $here 'app.manifest'
& $csc /nologo /target:winexe /optimize+ /platform:anycpu /utf8output `
    "/out:$out" "/win32icon:$ico" "/win32manifest:$manifest" `
    "/resource:$ico,LifeInvader.app.ico" "/resource:$png,LifeInvader.icon.png" `
    /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll `
    $src
if ($LASTEXITCODE -ne 0) { throw "Compilation failed ($LASTEXITCODE)." }
Write-Host "Built $out"
