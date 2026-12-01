# Match native screenshots to the SDK frames sent to the rendered GLB.
param([Parameter(Mandatory)][string]$Native, [Parameter(Mandatory)][string]$Capture)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$trace = Get-Content -Raw (Join-Path $Capture 'voxell-rendered-pose-parity.json') | ConvertFrom-Json
$start = (Get-Content -Raw (Join-Path $Capture 'reference-replay.video.json') | ConvertFrom-Json).startedAt
$sheet = [Drawing.Bitmap]::new(1400, 500)
$graphics = [Drawing.Graphics]::FromImage($sheet)
$graphics.Clear([Drawing.Color]::FromArgb(24,30,40))
$font = [Drawing.Font]::new('Segoe UI',11)
$graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$times = @(3.0,3.2,3.45,4.2)
try {
    for ($i=0; $i -lt $times.Count; $i++) {
        $tick = [Math]::Round($times[$i]*60)
        $sample = 0..($trace.rows.Count-1) | Sort-Object { [Math]::Abs($trace.rows[$_][0]-$tick) } | Select-Object -First 1
        $time = ($trace.capturedAt[$sample]-$start)/1000
        $screenshot = Join-Path $Capture "rendered-turn-$i.png"
        & ffmpeg -loglevel error -y -ss $time -i (Join-Path $Capture 'reference-replay.webm') -frames:v 1 $screenshot
        if ($LASTEXITCODE) { throw 'Could not decode the captured video' }
        $nativeImage = [Drawing.Bitmap]::new((Join-Path $Native ('{0:D2}.png' -f (8+$i))))
        $scene = [Drawing.Bitmap]::new($screenshot)
        try {
            # Locate the brightly lit original mesh in the native viewport, excluding the inspector.
            $xmin=$nativeImage.Width; $xmax=0; $ymin=$nativeImage.Height; $ymax=0
            for ($x=400;$x -lt $nativeImage.Width;$x+=6) {
                for ($y=140;$y -lt $nativeImage.Height-60;$y+=6) {
                    $p=$nativeImage.GetPixel($x,$y)
                    if ($p.R -gt 185 -and $p.G -gt 185 -and $p.B -gt 185) {
                        $xmin=[Math]::Min($x,$xmin); $xmax=[Math]::Max($x,$xmax)
                        $ymin=[Math]::Min($y,$ymin); $ymax=[Math]::Max($y,$ymax)
                    }
                }
            }
            $height=[Math]::Max(300,$ymax-$ymin+48); $width=$height*1.59
            $nativeRect=[Drawing.RectangleF]::new(($xmin+$xmax-$width)/2,($ymin+$ymax-$height)/2,$width,$height)
            $sceneRect=[Drawing.RectangleF]::new($scene.Width*.22,$scene.Height*.34,$scene.Width*.42,$scene.Width*.42/1.59)
            $graphics.DrawImage($nativeImage,[Drawing.RectangleF]::new(350*$i,28,350,220),$nativeRect,[Drawing.GraphicsUnit]::Pixel)
            $graphics.DrawImage($scene,[Drawing.RectangleF]::new(350*$i,278,350,220),$sceneRect,[Drawing.GraphicsUnit]::Pixel)
            $graphics.DrawString("Voxell native   $($times[$i]) s", $font,[Drawing.Brushes]::White,350*$i+8,4)
            $graphics.DrawString("DCL Explorer   tick $($trace.rows[$sample][0]) / 60 Hz", $font,[Drawing.Brushes]::White,350*$i+8,254)
        } finally { $nativeImage.Dispose(); $scene.Dispose() }
    }
    $sheet.Save((Join-Path $Capture 'turn-comparison.jpg'),[Drawing.Imaging.ImageFormat]::Jpeg)
} finally { $font.Dispose(); $graphics.Dispose(); $sheet.Dispose() }
