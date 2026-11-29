# Draws a SPECIMEN vehicle RC image (fake data) for demoing the HFC Document Collection Agent.
#   powershell -File samples\make-specimen-rc.ps1
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot 'specimen-rc-MH12AB1234.png'
$w = 1000; $h = 620
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::FromArgb(236, 244, 250))

$navy = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(20, 50, 100))
$ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(25, 25, 25))
$grey = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(90, 90, 90))
$red = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(70, 200, 30, 30))
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(20, 50, 100)), 3

$g.FillRectangle($navy, 0, 0, $w, 90)
$white = [System.Drawing.Brushes]::White
$g.DrawString('GOVERNMENT OF MAHARASHTRA - TRANSPORT DEPARTMENT', (New-Object System.Drawing.Font 'Arial', 16, ([System.Drawing.FontStyle]::Bold)), $white, 30, 14)
$g.DrawString('CERTIFICATE OF REGISTRATION (FORM 23)  -  RTO PUNE (MH12)', (New-Object System.Drawing.Font 'Arial', 13), $white, 30, 50)
$g.DrawRectangle($pen, 15, 105, $w - 30, $h - 125)

$label = New-Object System.Drawing.Font 'Arial', 12
$value = New-Object System.Drawing.Font 'Consolas', 17, ([System.Drawing.FontStyle]::Bold)
$rows = @(
    @('Regn. Number', 'MH12AB1234'),
    @('Date of Regn.', '18/03/2021'),
    @("Owner's Name", 'RAHUL VERMA'),
    @('Maker / Manufacturer', 'HERO MOTOCORP LTD'),
    @("Maker's Model", 'SPLENDOR PLUS'),
    @('Chassis Number', 'MBLHAW123L1234567'),
    @('Engine / Motor Number', 'HA11EVL1234567'),
    @('Mfg. Month / Year', '03/2021'),
    @('Fuel / Class', 'PETROL / M-CYCLE/SCOOTER')
)
$y = 125
foreach ($r in $rows) {
    $g.DrawString($r[0], $label, $grey, 40, $y + 5)
    $g.DrawString($r[1], $value, $ink, 330, $y)
    $y += 50
}

# Diagonal SPECIMEN watermark so this can never pass as a real RC.
$g.TranslateTransform(560, 380); $g.RotateTransform(-22)
$g.DrawString('SPECIMEN - DEMO ONLY', (New-Object System.Drawing.Font 'Arial', 46, ([System.Drawing.FontStyle]::Bold)), $red, -330, -40)
$g.ResetTransform()

$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"Wrote $out"
