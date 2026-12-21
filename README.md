# EstágioBot — Salvador & RMS (`bot_estagios`)

Bot automatizado em **Node.js + TypeScript** para buscar e monitorar vagas de estágio em **Salvador e Região Metropolitana (RMS)** + **Remoto**, filtrando por cursos e disparando alertas formatados para **Telegram** e **WhatsApp** com **Painel Web** completo.

## Fontes Suportadas

- **Gupy** (`portal.gupy.io`): busca em Bahia + vagas remotas via dados SSR estruturados.
- **CIEE** (`api.ciee.org.br`): consulta a vitrine pública de estágios por código IBGE dos municípios da RMS.
- **Nube** (`nube.com.br`): consulta listagem pública de estágios filtrando BA/RMS/Home Office e enriquecendo cursos/requisitos apenas das vagas novas.
- **LinkedIn** (`jobs-guest`): consulta pública com pausa automática em caso de `429`/`authwall`.
- **Alertas de E-mail (IMAP)**: opcional — ideal para encaminhar alertas de vaga do próprio LinkedIn/CIEE sem depender de scraping.
- **Monitor de Canais/Grupos**: Telegram Userbot (`teleproto`) + grupos do WhatsApp (`@whiskeysockets/baileys`) com filtro automático pelos cursos e cidades marcados.

## Cursos Pré-selecionados

O catálogo completo de Salvador (instituições públicas e privadas) já vem com os 7 cursos iniciais pré-marcados por padrão:
- Análise e Desenvolvimento de Sistemas (ADS)
- Engenharia da Computação
- Engenharia de Controle e Automação
- Engenharia Mecânica
- Administração
- Ciências Contábeis
- Farmácia

E permite marcar dezenas de outros cursos ou adicionar cursos personalizados diretamente pelo Painel Web.

## Cidades da RMS incluídas

**Pré-selecionadas (6):** Salvador, Lauro de Freitas, Camaçari, Simões Filho, Candeias, Dias d'Ávila.  
**Disponíveis na RMS (13):** mais Mata de São João, Pojuca, São Sebastião do Passé, Madre de Deus, São Francisco do Conde, Vera Cruz e Itaparica (além de vagas 100% Remoto e Híbrido).

## Comandos no Windows

```powershell
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run dev
```

Acesse o painel em `http://127.0.0.1:3010` (ou configure `PORT` no `.env`).
