# Deploy 24/7 no Android Termux (via SSH + PM2)

> **Regra de ouro:** se você já roda o `bot-promocoes` na porta `3000` do Termux, rode o `bot-estagios` na porta **`3010`** e use **outro botToken do `@BotFather`** e **outro número/sessão WhatsApp** (ou diretório `data/` isolado). Nunca rode duas instâncias com o mesmo `botToken` ao mesmo tempo.

## 1. Preparar pasta no Termux (primeira vez)

```bash
mkdir -p ~/bot-estagios
```

No Windows (PowerShell), gere o build e envie `package.json`, `pnpm-workspace.yaml`, `dist/`, `public/`:

```powershell
pnpm run build
if ($LASTEXITCODE -eq 0) {
  tar -czf bot-estagios-init.tar.gz package.json pnpm-workspace.yaml dist public .env.example
  scp -P 8022 bot-estagios-init.tar.gz u0_a311@192.168.1.81:~/
}
```

No Termux:

```bash
tar -xzf ~/bot-estagios-init.tar.gz -C ~/bot-estagios
cd ~/bot-estagios
pnpm install --prod
HOST=0.0.0.0 PORT=3010 pm2 start dist/index.js --name bot-estagios
pm2 save
```

## 2. Atualizações rápidas com histórico das últimas 5 versões (preserva `data/`)

```powershell
cd "c:\Users\Jefferson M\Documents\programa\bot_estagios"; pnpm run build; if ($LASTEXITCODE -eq 0) { $ts = Get-Date -Format "yyyyMMdd-HHmmss"; $pkg = "bot-estagios-$ts.tar.gz"; tar -czf $pkg package.json pnpm-workspace.yaml dist public .env.example; if ($LASTEXITCODE -eq 0) { scp -P 8022 $pkg u0_a311@192.168.1.81:~/; if ($LASTEXITCODE -eq 0) { Remove-Item $pkg; ssh -p 8022 u0_a311@192.168.1.81 "mkdir -p ~/bot-estagios-backups && mv ~/$pkg ~/bot-estagios-backups/ && rm -rf ~/bot-estagios/dist ~/bot-estagios/public && tar -xzf ~/bot-estagios-backups/$pkg -C ~/bot-estagios && rm -f ~/bot-estagios-init.tar.gz ~/bot-estagios-update.tar.gz && ls -1t ~/bot-estagios-backups/*.tar.gz | tail -n +6 | xargs -I{} rm -f {} && (pm2 restart bot-estagios || (cd ~/bot-estagios && HOST=0.0.0.0 PORT=3010 pm2 start dist/index.js --name bot-estagios)) && pm2 save" } } }
```

Para voltar para uma versão anterior no Termux em caso de erro:

```bash
ls -1t ~/bot-estagios-backups/*.tar.gz
# Copie o nome de uma das últimas 5 versões e restaure:
rm -rf ~/bot-estagios/dist ~/bot-estagios/public && tar -xzf ~/bot-estagios-backups/ARQUIVO.tar.gz -C ~/bot-estagios && pm2 restart bot-estagios
```

## 3. Como reativar o bot no Termux (se fechou ou reiniciou o celular)

Abra o **Termux** no celular e rode:

```bash
termux-wake-lock
pm2 resurrect || pm2 restart bot-estagios
pm2 status
```

Se ele ainda não aparecer no `pm2 status`, inicie novamente na pasta do projeto:

```bash
cd ~/bot-estagios
HOST=0.0.0.0 PORT=3010 pm2 start dist/index.js --name bot-estagios
pm2 save
```

*(Para acompanhar os logs no celular: `pm2 logs bot-estagios` — aperte `Ctrl+C` para sair sem parar o bot. Se quiser também reativar envios parados pelo bot, envie `!retomar` no WhatsApp/Telegram.)*

## 4. Painel Web online (configurar de qualquer lugar, R$ 0)

- **Na rede Wi-Fi de casa:** `http://192.168.1.81:3010`
- **Pelo Telegram/WhatsApp (R$ 0, funciona de qualquer lugar):** use `/editarcursos`, `/cursos del ads, farmacia`, `!curso add direito` ou `!mandar ads`.
- **Painel Web acessível fora de casa (R$ 0, sem domínio e sem VPS):**
  1. Instale o túnel oficial gratuito da Cloudflare no Termux e garanta o DNS do Termux (uma única vez):
     ```bash
     pkg install -y tur-repo && pkg install -y cloudflared
     mkdir -p $PREFIX/etc && printf "nameserver 1.1.1.1\nnameserver 8.8.8.8\n" > $PREFIX/etc/resolv.conf
     ```
     *(O bot já inicia o `cloudflared` usando `--protocol http2` para funcionar em Android/redes móveis sem bloquear UDP QUIC e aguarda o registro antes de enviar o link, evitando Error 1033.)*
  2. Defina uma senha forte (no `.env` em `PANEL_PASSWORD=sua_senha` ou na aba **Sistema & Logs** ou enviando `!painel senha suasenha`).
  3. Para gerar o link online a qualquer momento:
     - Envie **`!painel`** no WhatsApp ou **`/painel`** no Telegram — o bot liga o túnel e manda o link `https://...trycloudflare.com` na conversa!
     - Ou ative **Ligar túnel automaticamente ao iniciar o bot** na aba **Sistema & Logs** (ou `PANEL_TUNNEL=auto` no `.env`).
  4. Para fechar o acesso externo: envie **`!painel desligar`** ou clique em **🔌 Desligar** no painel.
