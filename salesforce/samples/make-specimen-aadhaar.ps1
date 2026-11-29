# Draws a SPECIMEN Aadhaar image (fake, masked data) for demoing the HFC Document Collection Agent.
# Aadhaar validation in the agent is simulated, so this only needs to look like the document.
#   powershell -File samples\make-specimen-aadhaar.ps1
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot 'specimen-aadhaar-rahul-verma.png'
$w = 900; $h = 520
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::White)

$orange = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(240, 120, 30))
$green = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(20, 130, 60))
$ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(25, 25, 25))
$red = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(70, 200, 30, 30))
$g.FillRectangle($orange, 0, 0, $w, 70)
$g.FillRectangle($green, 0, $h - 50, $w, 50)
$g.DrawString('GOVERNMENT OF INDIA', (New-Object System.Drawing.Font 'Arial', 22, ([System.Drawing.FontStyle]::Bold)), [System.Drawing.Brushes]::White, 30, 18)

$g.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(225, 225, 225))), 40, 110, 170, 210)
$g.DrawString('PHOTO', (New-Object System.Drawing.Font 'Arial', 14), $ink, 92, 205)

$f = New-Object System.Drawing.Font 'Arial', 18
$g.DrawString('Rahul Verma', (New-Object System.Drawing.Font 'Arial', 22, ([System.Drawing.FontStyle]::Bold)), $ink, 250, 120)
$g.DrawString('DOB: 14/07/1992', $f, $ink, 250, 175)
$g.DrawString('MALE', $f, $ink, 250, 215)
$g.DrawString('XXXX XXXX 4821', (New-Object System.Drawing.Font 'Consolas', 30, ([System.Drawing.FontStyle]::Bold)), $ink, 250, 330)
$g.DrawString('Aadhaar - Aam Aadmi ka Adhikar', (New-Object System.Drawing.Font 'Arial', 14), [System.Drawing.Brushes]::White, 30, $h - 38)

$g.TranslateTransform(450, 260); $g.RotateTransform(-20)
$g.DrawString('SPECIMEN - DEMO ONLY', (New-Object System.Drawing.Font 'Arial', 42, ([System.Drawing.FontStyle]::Bold)), $red, -300, -35)
$g.ResetTransform()

$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"Wrote $out"
