# Draws a SPECIMEN electricity bill (fake data). Upload it as the "RC" to show the agent
# rejecting a document that isn't a vehicle registration document.
#   powershell -File samples\make-specimen-electricity-bill.ps1
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot 'specimen-electricity-bill-NOT-an-RC.png'
$w = 900; $h = 560
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::White)

$teal = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(0, 105, 120))
$ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(25, 25, 25))
$grey = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(100, 100, 100))
$red = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(70, 200, 30, 30))
$g.FillRectangle($teal, 0, 0, $w, 80)
$g.DrawString('SAMPLE POWER DISTRIBUTION CO. LTD', (New-Object System.Drawing.Font 'Arial', 20, ([System.Drawing.FontStyle]::Bold)), [System.Drawing.Brushes]::White, 30, 14)
$g.DrawString('ELECTRICITY BILL - OCTOBER 2026', (New-Object System.Drawing.Font 'Arial', 13), [System.Drawing.Brushes]::White, 30, 50)

$label = New-Object System.Drawing.Font 'Arial', 13
$value = New-Object System.Drawing.Font 'Consolas', 16, ([System.Drawing.FontStyle]::Bold)
$rows = @(
    @('Consumer Name', 'RAHUL VERMA'),
    @('Consumer Number', '170012345678'),
    @('Billing Address', 'FLAT 12, SHIVAJI NAGAR, PUNE 411005'),
    @('Units Consumed', '184 kWh'),
    @('Bill Date', '05/11/2026'),
    @('Due Date', '25/11/2026'),
    @('Amount Payable', 'Rs. 1,642.00')
)
$y = 110
foreach ($r in $rows) {
    $g.DrawString($r[0], $label, $grey, 40, $y + 4)
    $g.DrawString($r[1], $value, $ink, 300, $y)
    $y += 52
}

$g.TranslateTransform(450, 300); $g.RotateTransform(-20)
$g.DrawString('SPECIMEN - DEMO ONLY', (New-Object System.Drawing.Font 'Arial', 42, ([System.Drawing.FontStyle]::Bold)), $red, -300, -35)
$g.ResetTransform()

$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"Wrote $out"
