<#
  把 Windows 账户密码存成当前用户的 DPAPI 密文。
  - 明文只存在于本进程内存与输入框，不落盘、不进命令行。
  - 侧车用同一个 entropy 解密；换用户或换机器都解不开。
  用法：powershell -ExecutionPolicy Bypass -File native\credential\store-credential.ps1
#>
param(
  [string]$Path = (Join-Path $env:USERPROFILE '.dsh\pcwork\credential.dpapi'),
  [string]$Entropy = 'PCWork.v1',
  [string]$Prompt = 'PCWork 需要用你的 Windows 账户登录独立桌面（密码只以 DPAPI 密文留在本机）',
  [switch]$Stdin
)

Add-Type -AssemblyName System.Security

# 明文只有这一个出口：弹框与 stdin 两条入口都走到这里
function Save-Secret([string]$text, [string]$path, [string]$entropy) {
  if ([string]::IsNullOrEmpty($text)) {
    Write-Output 'empty password'
    exit 1
  }
  $plain = [System.Text.Encoding]::UTF8.GetBytes($text)
  $salt = [System.Text.Encoding]::UTF8.GetBytes($entropy)
  $blob = [System.Security.Cryptography.ProtectedData]::Protect($plain, $salt, 'CurrentUser')

  $dir = Split-Path -Parent $path
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllBytes($path, $blob)

  # 明文尽快从内存里抹掉
  [Array]::Clear($plain, 0, $plain.Length)
  Write-Output ("stored {0} bytes -> {1}" -f $blob.Length, $path)
}

# 设置页把密码经 stdin 交进来：不弹框，明文也不进命令行
if ($Stdin) {
  $text = [Console]::In.ReadToEnd()
  # 管道会补一个行尾，不能把它算进密码
  $text = $text -replace "\r?\n$", ''
  Save-Secret $text $Path $Entropy
  return
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'PCWork 凭据'
$form.ClientSize = New-Object System.Drawing.Size(420, 150)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false

$label = New-Object System.Windows.Forms.Label
$label.Text = $Prompt
$label.AutoSize = $false
$label.SetBounds(16, 14, 388, 44)
$form.Controls.Add($label)

$box = New-Object System.Windows.Forms.TextBox
$box.UseSystemPasswordChar = $true
$box.SetBounds(16, 62, 388, 24)
$form.Controls.Add($box)

$ok = New-Object System.Windows.Forms.Button
$ok.Text = '保存'
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$ok.SetBounds(232, 104, 82, 28)
$form.Controls.Add($ok)

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '取消'
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$cancel.SetBounds(322, 104, 82, 28)
$form.Controls.Add($cancel)

$form.AcceptButton = $ok
$form.CancelButton = $cancel

if ($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
  Write-Output 'cancelled'
  exit 1
}
Save-Secret $box.Text $Path $Entropy
$box.Clear()
