param(
  [string]$TermuxHost = "u0_a311@192.168.1.81",
  [int]$Port = 8022,
  [switch]$SkipGitPush
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "1/4 Validando TypeScript, build e testes..." -ForegroundColor Cyan
pnpm run typecheck
if ($LASTEXITCODE -ne 0) { throw "typecheck falhou" }
pnpm run build
if ($LASTEXITCODE -ne 0) { throw "build falhou" }
pnpm test
if ($LASTEXITCODE -ne 0) { throw "testes falharam" }

if (-not $SkipGitPush) {
  Write-Host "2/4 Enviando para o GitHub (origin main)..." -ForegroundColor Cyan
  git push origin main
  if ($LASTEXITCODE -ne 0) { throw "git push falhou" }
}

$ts = Get-Date -Format "yyyyMMdd-HHmmss"
$pkg = "bot-estagios-$ts.tar.gz"
Write-Host "3/4 Gerando pacote $pkg..." -ForegroundColor Cyan
tar -czf $pkg package.json pnpm-workspace.yaml dist public .env.example
if ($LASTEXITCODE -ne 0) { throw "tar falhou" }

try {
  Write-Host "4/4 Enviando para Termux ($TermuxHost`:$Port) e reiniciando PM2..." -ForegroundColor Cyan
  scp -P $Port $pkg "${TermuxHost}:~/"
  if ($LASTEXITCODE -ne 0) { throw "scp falhou" }

  $remoteCmd = "mkdir -p ~/bot-estagios-backups && mv ~/$pkg ~/bot-estagios-backups/ && rm -rf ~/bot-estagios/dist ~/bot-estagios/public && tar -xzf ~/bot-estagios-backups/$pkg -C ~/bot-estagios && rm -f ~/bot-estagios-init.tar.gz ~/bot-estagios-update.tar.gz && ls -1t ~/bot-estagios-backups/*.tar.gz | tail -n +6 | xargs -r rm -f && (pm2 restart bot-estagios || (cd ~/bot-estagios && HOST=0.0.0.0 PORT=3010 pm2 start dist/index.js --name bot-estagios)) && pm2 save"
  ssh -p $Port $TermuxHost $remoteCmd
  if ($LASTEXITCODE -ne 0) { throw "deploy remoto falhou" }
  Write-Host "Deploy concluido com sucesso!" -ForegroundColor Green
} finally {
  Remove-Item -Force $pkg -ErrorAction SilentlyContinue
}
