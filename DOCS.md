# Documentação — Backend (`backend_conversor`)

Backend em **Node.js + TypeScript + Express 5**, publicado na **Vercel** (serverless). Ele é o cérebro do sistema: recebe eventos de ligações do **GoTo Connect**, baixa a gravação, **transcreve**, **resume com o Claude Haiku 5.5** (Gemini de reserva), avisa o desktop em **tempo real (Ably)** e cria **chamados no Suite360/SuiteWeb** — sempre com um passo de revisão antes de criar de verdade.

> Este é o documento mais importante do projeto. O app desktop (`conversor_WAV_txt`) é só a "cara" — quase toda a lógica vive aqui.

---

## Índice

1. [Visão geral e fluxos](#1-visão-geral-e-fluxos)
2. [Como rodar (local e Vercel)](#2-como-rodar-local-e-vercel)
3. [Arquitetura e organização do código](#3-arquitetura-e-organização-do-código)
4. [Endpoints (API)](#4-endpoints-api)
5. [Integrações externas](#5-integrações-externas)
6. [Regras de negócio importantes](#6-regras-de-negócio-importantes)
7. [Custos (Gemini e infraestrutura)](#7-custos-gemini-e-infraestrutura)
8. [Variáveis de ambiente (explicação de cada chave)](#8-variáveis-de-ambiente-explicação-de-cada-chave)
9. [Segurança — pontos de atenção](#9-segurança--pontos-de-atenção)
10. [Erros e como são tratados](#10-erros-e-como-são-tratados)

---

## 1. Visão geral e fluxos

O sistema existe para **transformar ligações telefônicas em chamados** automaticamente, sem digitação manual, mas **com conferência humana obrigatória**.

### Fluxo principal — ligação vira chamado

```
GoTo (ligação encerra)
   │  webhook POST /goto/webhook/<token>
   ▼
Backend responde 200 na hora e processa em segundo plano
   │  descobre quem participou (ramais) e o número externo
   ▼
Publica "call-ended" no Ably, no canal do ramal (ramal:<ramal>)
   │
   ▼
Desktop recebe em tempo real → mostra popup "Chamada encerrada"
   │  usuário clica "Abrir chamado"
   ▼
POST /goto/chamado/preview
   │  baixa gravação → transcreve (Gemini) → resume (Gemini)
   │  resolve cliente (telefone), assunto, setor, executor, origem
   ▼
Desktop mostra o MODAL DE REVISÃO (tudo editável)
   │  usuário confere/ajusta e confirma
   ▼
POST /goto/chamado/criar
   │  idempotência (não duplica) + dry-run gate
   ▼
Chamado criado no Suite360 → devolve o protocolo
```

### Fluxo secundário — transcrever/resumir arquivo manual

O desktop também tem uma aba "Transcrever & Resumir" para arquivos avulsos (`.wav`/`.srt`), que usa `POST /processar-upload`, `POST /transcricao`, `POST /resumo` e `POST /processar`. Não cria chamado.

### Fluxo de administração — custos de IA

`GET /admin` serve um painel (HTML com gráficos Chart.js e ícones **Lucide** — a mesma biblioteca do app desktop, via `<i data-lucide="nome">` + `lucide.createIcons()`) que consulta `GET /admin/uso` para mostrar quanto foi gasto em tokens do Gemini, convertido para BRL. O painel oferece:

- **Filtro por período** (7/30 dias, mês atual, tudo, ou intervalo personalizado) — todas as views recalculam.
- **Custo por dia (R$)**, **transcrição vs. resumo** (rosca), **custo por modelo** e **tendência do custo médio por ligação**.
- **Comparativo** com o período anterior (▲▼ %), **projeção do mês** (no ritmo atual), **ranking dos dias mais caros** e **tabela de custo por dia** ordenável.
- **Gasto por ramal / usuário** (ver nota abaixo), **exportação CSV** (por dia e por ramal), **auto-atualização** (5 min) e **câmbio USD→BRL editável** (recalcula os R$ na hora).
- **Câmbio de cada dia** (desde 04/11/2026): o R$ de um dia usa o **fechamento USD→BRL daquele dia**, então o dólar subir hoje não muda os meses passados — igual ao preço do Claude. `cotacoesDosDias` (`pricing.ts`) busca os dias encerrados que faltam (AwesomeAPI; reserva **PTAX venda do Banco Central**) e grava cada um uma vez no hash `fx:usdbrl:dia`. Fim de semana e feriado herdam o último dia útil, e só são gravados depois que sai a cotação de um dia posterior (antes disso não dá para separar feriado de fonte atrasada). Hoje, e dia ainda sem fechamento, usam a cotação atual. A busca roda ao abrir o painel, no máximo a cada 3 h (6 h depois de falha). Se as duas fontes falharem, o cartão de custo mostra "câmbio histórico indisponível desde dd/mm" e o motivo vai para o `/admin/erros`. O campo **Câmbio R$** vazio segue o câmbio de cada dia; com um valor, **simula** todos os dias com ele. O relatório "Por dia" traz a coluna `cambio`.

> **Atribuição por ramal/usuário é _forward-only_.** O consumo passou a ser gravado com o ramal/usuário
> do escritório (interna → quem ligou; externa → quem atendeu) em `recordUsage`, em hashes paralelos
> `uso:du:<dia>` (`modelo::op::ramal::métrica`) + `uso:ramais` (ramal → nome). O histórico **anterior** a
> essa mudança não tem ramal e aparece como "não atribuído" no painel.

---

## 2. Como rodar (local e Vercel)

### Local (desenvolvimento)

```bash
npm install
cp .env.example .env      # e preencha as chaves
npm run dev               # tsx src/index.ts (hot start)
```

O servidor sobe em `http://localhost:3000` (ou `PORT`). Teste rápido:

```bash
curl http://localhost:3000/health
# { "ok": true, "status": "up", "timestamp": "..." }
```

Scripts (`package.json`):

| Script            | Faz                                              |
| ----------------- | ------------------------------------------------ |
| `npm run dev`   | Roda direto o TypeScript com`tsx` (sem build). |
| `npm run build` | Compila com`tsc` para `dist/`.               |
| `npm start`     | Roda`node dist/index.js` (usa o build).        |

### Vercel (produção)

- **Não há `vercel.json`.** A Vercel usa o **export default** do Express em `src/app.ts` como handler serverless.
- As variáveis de ambiente são configuradas em **Project Settings → Environment Variables** (nunca no `.env`, que é local).
- O `PORT` é ignorado na Vercel (o runtime cuida disso).
- **Atenção serverless:** cada invocação pode ser um processo novo. Por isso o **storage (Upstash/KV) é obrigatório** em produção — sem ele, tokens do GoTo, fila de eventos e idempotência ficam só em memória e se perdem entre invocações. Além disso, o **Whisper local não funciona na Vercel** (precisa de ffmpeg/cmake); quando `VERCEL` está setado, o código troca a transcrição para o **Gemini** automaticamente.

---

## 3. Arquitetura e organização do código

Express com a divisão clássica **rotas → controllers → services**. Regra de ouro: **controllers orquestram, services falam com o mundo externo** (Gemini, GoTo, Ably, Redis, Suite360).

### Wiring da aplicação (`src/app.ts`)

Ordem dos middlewares:

1. `disable("x-powered-by")`
2. **CORS** (manual): `Access-Control-Allow-Origin: *`, métodos `GET,POST,PUT,PATCH,DELETE,OPTIONS`, headers incluindo `Content-Type, Authorization, x-app-token`; responde `OPTIONS` com `204`.
3. `express.json({ limit: "5mb" })`
4. `requestLogger` (loga `MÉTODO URL status tempo`)
5. **Router montado DUAS vezes:** em `/` **e** em `/api`. Ou seja, toda rota existe como `/health` **e** `/api/health`. O desktop chama sempre com o prefixo **`/api`**.
6. `notFoundHandler` → `errorHandler` (sempre por último).

`src/index.ts` é o entrypoint local (carrega `dotenv`, lê `PORT`, sobe o servidor). `src/server.ts` tem o `startHttpServer()` (valida a porta, faz `listen`, com fallback de porta se `EADDRINUSE`).

### Mapa de pastas

```
src/
├── index.ts                 Entrypoint local (dotenv, PORT, sobe servidor)
├── server.ts                startHttpServer() — listen + fallback de porta
├── app.ts                   Express app + export default (handler da Vercel)
│
├── routes/
│   └── api.routes.ts        Único router; aplica appAuth e registra tudo
│
├── controllers/
│   ├── api.controller.ts        Transcrição/resumo genéricos + health
│   ├── goto.controller.ts       OAuth, webhook, setup, ably-token, eventos,
│   │                            histórico, chamado; e analisarChamada (reusada)
│   ├── suite360.controller.ts   preview/criar chamado + proxies de dropdown
│   └── admin.controller.ts      Painel de custos (/admin e /admin/uso)
│
├── services/
│   ├── gemini.ts            Prompt + schema do resumo; Claude primeiro, Gemini de reserva
│   ├── claude.ts            Chamada ao Claude Haiku 5.5 (JSON estruturado + tokens)
│   ├── geminiThinking.ts    Config de "thinking" por família de modelo (custo)
│   ├── transcricao.ts       Transcrição: Whisper local OU Gemini; ffmpeg; retries
│   ├── gotoAuth.ts          OAuth 2.0 do GoTo (authorize, troca de code, refresh)
│   ├── gotoApi.ts           REST do GoTo (accountKey, webhook, report, gravação)
│   ├── ably.ts              Publica call-ended; emite token temporário por ramal
│   ├── store.ts             Redis/KV (Upstash) + fallback memória; idempotência
│   ├── suite360.ts          Cliente da API Suite + TODOS os resolvers + criarChamado
│   ├── usage.ts             Contadores de uso de tokens (por dia/modelo/operação)
│   └── pricing.ts           Tabela de preço (Gemini, Claude, Deepgram) + cotação USD→BRL
│
├── middlewares/
│   ├── appAuth.ts           Auth por token compartilhado (x-app-token)
│   ├── errorHandler.ts      Handler global de erros → JSON padronizado
│   ├── notFound.ts          404 ROUTE_NOT_FOUND
│   ├── requestLogger.ts     Log de requisições
│   └── upload.ts            Multer (upload de áudio, 300 MB, campo audioFile)
│
├── lib/errors.ts            Classe AppError + helpers
├── utils/
│   ├── http.ts              asyncHandler (captura erros de rotas async)
│   ├── paths.ts             Raiz do projeto (sobe até achar package.json)
│   └── request.ts           Validadores de body (ensureBodyObject, etc.)
└── types/                   Tipos auxiliares (multer, nodejs-whisper)
```

---

## 4. Endpoints (API)

> Toda rota funciona em `/<rota>` **e** em `/api/<rota>`. O desktop usa `/api`. As rotas de webhook/oauth/setup/admin/health são **isentas** da autenticação `x-app-token`.

### 4.1 Núcleo — transcrição e resumo (`api.controller.ts`)

| Método  | Rota                  | O que faz                                                                                |
| -------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `GET`  | `/health`           | Liveness:`{ ok, status: "up", timestamp }`.                                            |
| `POST` | `/transcricao`      | Transcreve um áudio (por`audioPath`) → `{ audioPath, srtPath, transcript }`.       |
| `POST` | `/resumo`           | Resume a partir de`srtPath`/`audioPath` → JSON de resumo.                           |
| `POST` | `/processar`        | Transcreve**e depois** resume, numa chamada só.                                   |
| `POST` | `/processar-upload` | Upload multipart (campo`audioFile`); flags `executarTranscricao`/`executarResumo`. |
| `POST` | `/processar_upload` | Alias com underscore da rota acima.                                                      |

### 4.2 GoTo (`goto.controller.ts`)

| Método  | Rota                     | O que faz                                                                                                  |
| -------- | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET`  | `/goto/oauth/start`    | Redireciona o super-admin para o consentimento do GoTo.*(isento de auth)*                                |
| `GET`  | `/goto/oauth/callback` | Troca o`code` por tokens, cria canal + assinatura do webhook, mostra página HTML. *(isento)*          |
| `POST` | `/goto/setup/:token`   | Recria canal + assinatura após deploy; protegido pelo`GOTO_WEBHOOK_TOKEN` na URL. *(isento)*          |
| `POST` | `/goto/webhook/:token` | Recebe eventos de ligação do GoTo; responde**200 na hora** e roteia em segundo plano. *(isento)* |
| `GET`  | `/goto/eventos`        | Polling do desktop: drena os eventos "call-ended" pendentes da fila.                                       |
| `GET`  | `/goto/historico`      | `?ramal&limit` — últimas ligações de um ramal (API de call-history).                                 |
| `GET`  | `/goto/ably-token`     | `?ramal` — devolve um TokenRequest do Ably escopado só naquele ramal. Desde a 1.9.5 o app manda também `versao`, `setor` e `pc`, anotados para a aba Online. |
| `GET`  | `/goto/ramal/conferir` | `?ramal` — o Perfil do app confere se o ramal digitado existe no GoTo (`GET /voice-admin/v1/extensions`, lista guardada 6 h por instância). Devolve `{ conferido, existe, sugestao? }`; a sugestão só cobre zero à esquerda (`60` → `060`). Lista vazia = `conferido: false` (o app salva assim mesmo); falha do GoTo = 502 `GOTO_RAMAIS_ERROR`. |
| `POST` | `/goto/chamado`        | Baixa a gravação, transcreve e resume para um`conversationSpaceId`.                                    |

### 4.3 Suite360 (`suite360.controller.ts`)

| Método  | Rota                      | O que faz                                                                     |
| -------- | ------------------------- | ----------------------------------------------------------------------------- |
| `POST` | `/goto/chamado/preview` | Monta o**rascunho completo** do chamado para revisão (não cria nada). |
| `POST` | `/goto/chamado/criar`   | Cria o chamado (com dry-run gate + idempotência).                            |
| `GET`  | `/suite360/clientes`    | `?q` ou `?cnpj` — busca manual de cliente (proxy).                       |
| `GET`  | `/suite360/tipos`       | `?q` — dropdown de tipos de chamado (Assunto).                             |
| `GET`  | `/suite360/setores`     | Dropdown de setores.                                                          |
| `GET`  | `/suite360/origens`     | Dropdown de origens do chamado.                                               |
| `GET`  | `/suite360/usuarios`    | `?q` — dropdown de usuários (executor).                                   |

> Os endpoints `/suite360/*` são **proxies**: o desktop nunca vê a chave do Suite; ele pede pro backend, que consulta o Suite com a `SUITE360_API_KEY` e devolve só a lista.

### 4.4 Admin (`admin.controller.ts`)

| Método | Rota           | O que faz                                                                                           |
| ------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `GET` | `/admin`     | Painel HTML autossuficiente de custos de IA (login próprio, gráficos).*(isento de auth de app)* |
| `GET` | `/admin/uso` | Relatório JSON de uso/custo; exige`Authorization: Bearer <ADMIN_PASSWORD>`. *(isento)*         |
| `GET` | `/admin/online` | Aba "Online": quem está com o app aberto, em qual versão e de qual setor; mesma senha. *(isento)* |

### Aba "Online" do `/admin` (`appOnline.ts`)

Mostra quem está com o app aberto agora, separado por setor, com a versão de cada um, o PC e a lista de quem precisa atualizar.

- **Online** = ocupação do canal `ramal:<ramal>` no Ably (`ramaisConectados`, uma chamada só à API REST v2 com `by=value`). Todo app aberto, até minimizado na bandeja, assina o canal do ramal; o número de assinantes é o de máquinas. Quem não configurou ramal não conecta no Ably e não aparece como online.
- **Versão, setor e PC pelo próprio app (1.9.5+):** o app manda `versao`, `setor` e `pc` (nome do Windows) junto do `ramal` no `GET /api/goto/ably-token`, que sai ao abrir e a cada renovação do token (~1 h). Fica no registro `a:<ramal>`, separado do `r:<ramal>` abaixo, porque a anotação pelo `User-Agent` não traz setor nem PC e os apagaria. Com o ramal aberto em duas máquinas, o PC mostrado é o da última conexão.
- **Versões anteriores à 1.9.5** = o Electron põe `<nome-do-app>/<versão>` no `User-Agent` de toda chamada feita pela **tela** do app. As do processo principal (vínculo, foto, token do Ably) saem como `node` e não servem. A versão é anotada em dois pontos:
  - middleware `versaoApp`: chamadas com `ramal` no corpo JSON ou na query (prévia, criar chamado, resumo, feedback);
  - conferência das Sugestões (`/gmail/triagem/conferir`): roda sozinha ~20 s depois de o app abrir, para todo mundo com conta Google, e traz o setor. O ramal da conta vem do vínculo (`ramalDaConta`).
- **Versão mais nova** = o `RELEASES` do release `latest` no GitHub, o mesmo arquivo que o app lê para se atualizar (cache de 10 min). Se o GitHub não responder, vale a maior versão vista, e a aba avisa.
- **Redis** (o gratuito já está apertado): `online:visto` (HASH `a:<ramal>`/`r:<ramal>`/`c:<conta>` → `{v, t, r?, s?, pc?}`) é gravado **no máximo 1 vez por hora por pessoa** por instância (versão, setor ou PC novos gravam na hora), mais `online:abriu:<dia>` (HSETNX, 1 vez por dia, TTL de 3 dias). Por isso a "última atividade" tem precisão de 1 h. Cada leitura do painel custa 3 comandos (os dois HASHes + `uso:ramais`); a aba atualiza a cada 1 min, só aberta e visível.
- **Status:** `online` (Ably), `saiu` (fora agora, mas usou o app hoje) e `offline`. O que não deu para ler (Ably, Redis, GitHub) volta em `avisos` e aparece na aba.

### Formato de resposta

- **Sucesso:** varia por rota (ver tabela). Geralmente `{ ok: true, ... }`.
- **Erro:** sempre `{ ok: false, error: { code, message, details? } }` (ver seção 9).

---

## 5. Integrações externas

### GoTo Connect

- **OAuth 2.0** (`gotoAuth.ts`): fluxo Authorization Code contra `GOTO_AUTH_BASE`. `GOTO_CLIENT_ID`/`GOTO_CLIENT_SECRET` no Basic auth, `GOTO_REDIRECT_URI` tem que bater exatamente. O **refresh token** é persistido no storage (ou semeado por `GOTO_REFRESH_TOKEN`). O access token fica em cache (memória → storage → refresh).
- **REST** (`gotoApi.ts`, base `GOTO_API_BASE`):
  - **accountKey**: de `GOTO_ACCOUNT_KEY`, senão do cache, senão via `GET /me`.
  - **Webhook**: cria o canal `POST /notification-channel/v1/channels/<GOTO_CHANNEL_NICKNAME>` apontando para `<GOTO_PUBLIC_BASE>/api/goto/webhook/<GOTO_WEBHOOK_TOKEN>`, e assina os eventos `STARTING`/`ENDING`.
  - **Relatório da ligação**: `GET /call-events-report/v1/reports/<conversationSpaceId>` (404 = ainda não pronto → o backend tenta de novo a cada 3 s, por até ~90 s). Se o GoTo falhar (5xx, 429, rede), só o aviso de ligação encerrada insiste, a cada 10 s dentro do mesmo limite; o preview e a criação desistem na hora, porque há uma pessoa esperando. Quem desiste deixa `[goto:relatorio] ... desistiu` no log.
  - **Gravação**: 2 passos — pega o `token` da gravação (precisa estar `UPLOADED`) e depois baixa o conteúdo (MP3/WAV) pro tmp.
- O webhook é **fire-and-ack**: responde 200 imediatamente e roteia o evento em segundo plano (`waitUntil` da Vercel).

### Ably (tempo real)

- A **root key `ABLY_API_KEY` fica só no backend**. Ele publica o evento `call-ended` no canal `ramal:<ramal>`.
- O desktop **nunca** recebe a root key: ele pede um **token temporário escopado** em `GET /goto/ably-token?ramal=<ramal>` (capability só de `subscribe` no próprio canal). Se `ABLY_API_KEY` estiver vazia, o push em tempo real é desligado.
- A root key também lê a **ocupação dos canais** (quantas conexões em cada `ramal:<ramal>`): é o "online" da aba Online do `/admin`.

### Upstash Redis / Vercel KV (storage)

- `store.ts` e `usage.ts` aceitam **os nomes do Upstash** (`UPSTASH_REDIS_REST_URL/TOKEN`) **ou** os da integração KV da Vercel (`KV_REST_API_URL/TOKEN`).
- Guarda: tokens/canal/accountKey do GoTo, fila de eventos, flags "chamado aberto", **registros e locks de idempotência** e contadores de uso de tokens.
- Sem storage → **fallback em memória volátil** (não persiste entre invocações serverless). Ok para dev local; **inaceitável em produção**.

### Claude (`@anthropic-ai/sdk`)

- Chave `ANTHROPIC_API_KEY`. Com ela, o **resumo** é feito pelo **Claude Haiku 5.5** (`claude-haiku-5-5`, fixo no código por decisão do dono — o Claude mais barato), com o mesmo prompt e o mesmo schema JSON do Gemini, esforço `low`. Sem a chave, o resumo fica todo no Gemini (é o rollback, sem deploy).
- Se o Claude falhar (fora do ar, chave recusada, crédito esgotado), o **Gemini assume** aquele resumo e o motivo vai para o `/admin/erros`.
- **O Claude não transcreve áudio**: a API só aceita texto, imagem e PDF (testado em 19/10/2026). A transcrição continua no Deepgram/Gemini.
- **A Anthropic não informa saldo por API** (e conta individual não acessa a Admin API de custos). O cartão "Claude" do painel mostra um saldo **estimado**: `CLAUDE_CREDITO_MENSAL_USD` menos o gasto em Claude registrado no mês.
- **Preço conferido no site todo dia** (`precoClaude.ts`): no máximo 1x/dia o backend lê `https://claude.com/pricing` (ao abrir o `/admin` e, em segundo plano, depois de um resumo do Claude). O Redis guarda uma entrada por **mudança** de preço (`preco:claude-haiku-5-5:historico`, "vale desde o dia X") e **cada dia é calculado com o preço vigente naquele dia**, como na fatura — uma mudança não reescreve o passado. Dias antes da primeira leitura usam a tabela do `pricing.ts`. Se a leitura falhar (site fora, layout novo), segue valendo o último preço lido, o cartão mostra "preço não conferido desde dd/mm", o motivo vai para o `/admin/erros` e o backend tenta de novo em 6 h. Mudança de preço também vira aviso no `/admin/erros`.

### Gemini (`@google/genai`)

- Chave `GEMINI_API_KEY` (ou `GOOGLE_API_KEY`). Usado para **transcrição** (upload do áudio + `generateContent`) e como **reserva do resumo** (`generateContent` com schema JSON forçado) quando o Claude falha ou não está configurado.
- Custo do "thinking" é minimizado via `geminiThinking.ts`. O uso de tokens é gravado no Redis e precificado em `pricing.ts` (tabela USD + cotação USD→BRL: o fechamento de cada dia para os dias encerrados e, para hoje, a atual com cache de 6h e fallback `GEMINI_USD_BRL` — ver "Câmbio de cada dia" na seção do painel).

### Suite360 / SuiteWeb

- Base `SUITE360_BASE_URL`, Bearer `SUITE360_API_KEY` (ou `SUITEWEB_API_KEY`). Envelope `{ success, data }`.
- Endpoints usados: `/whatsapp/contatos`, `/clientes`, `/tipos-chamado`, `/tipos-chamado/{id}/campos`, `/setores`, `/origens-chamado`, `/usuarios` (com `setor_id`), `/processos`, `/chamados/preview-executor`, `POST /chamados`.
- **DEV vs PROD:** têm URLs, chaves **e IDs** diferentes. O DEV (`http://10.10.1.183/...`) só é alcançável na rede interna — a **Vercel não alcança** esse IP. Por isso os resolvers trabalham **por nome** (robusto entre DEV e PROD).
- **Ampliação de 2026-08-21:** o `POST /chamados` passou a aceitar título, competência, prioridade (1=Baixa … 4=Urgente), visibilidade, prazo personalizado, chamado interno, usuários e vários setores vinculados, "criar já finalizado", disparo de e-mails, várias empresas (`cliente_ids` + `modo_criacao`), campos personalizados do assunto, processos vinculados e o responsável pela conclusão (`responsavel_conclusao_tipo`/`_id`, `setor_responsavel_conclusao_id`). A resposta ganhou `meta` (com **`avisos`** — o que não impediu a criação mas o usuário precisa ver) e dois erros novos: **413** e **429 DEBOUNCE** (corpo idêntico em <500 ms — **não re-tentar**, o primeiro pedido provavelmente passou). O `GET /usuarios?setor_id=` finalmente filtra de verdade, destravando o filtro de executor por setor que estava descartado desde 18/08.
- **Onde isso vive no código:** `services/chamadoPayload.ts` monta o corpo (whitelist campo a campo; campo vazio não vai), `services/chamadoFluxo.ts` executa o fluxo de criação compartilhado pelas 4 fontes, e `services/chamadoRefs.ts` transforma as sugestões da IA em ids utilizáveis para o modal.

---

## 6. Regras de negócio importantes

### Dry-run (simular vs criar de verdade)

`SUITE360_DRY_RUN` controla o `POST /chamados`:

- **`1` (padrão)** → **simula**: `criarChamado` devolve `{ dryRun: true, body }` (o JSON que *seria* enviado). Nada é criado. No modal aparece "Prévia do envio".
- **`0` / `false` / `no` / `off`** → **cria de verdade**.

### Idempotência (não duplica chamado)

O fluxo é o mesmo para as 4 fontes (`services/chamadoFluxo.ts`), com o `ns` mudando por origem (`goto`/`gmail`/`chat`/`gravacao`):

1. `getChamadoCriado(chave, ns)` — se já existe chamado para esse item, devolve o **protocolo existente** (não cria de novo).
2. Senão, `reservarCriacao(chave, ns)` — lock atômico `SET NX EX 120`. Se outra pessoa já está criando o mesmo, retorna **409 `CHAMADO_EM_CRIACAO`**.
3. Cria o chamado; em erro, libera o lock. Em sucesso, salva `{ id, protocolo }` (TTL 30 dias) e libera o lock.

Isso resolve o caso da **ligação interna**: se uma pessoa abriu o chamado, a outra não consegue abrir um duplicado para a mesma ligação. (O Suite ainda tem um debounce próprio que rejeita corpos idênticos em <500ms — quando ele dispara, o backend devolve `SUITE_DEBOUNCE` e o app **não** manda tentar de novo, porque o primeiro envio provavelmente passou.)

> **Corrigido em 2026-08-21:** até então `gmail`, `chat` e `gravacao` respondiam ao dry-run **antes** desse bloco — ou seja, no modo que roda em produção hoje, 3 das 4 fontes não tinham proteção nenhuma contra duplicata. Só a ligação tinha. Agora a idempotência vale nos dois modos, com TTL de 10 min em dry-run e uma escotilha `forcarRecriacao: true` no body para re-testar o mesmo item em desenvolvimento.

### Resolução automática dos campos do chamado (os "resolvers")

Ao montar o preview, o backend tenta preencher tudo sozinho (o usuário confirma no modal):

- **Cliente**:
  - **Ligação interna** → **cliente padrão do escritório** (CONTAS Serviços Contábeis S/S), via `resolverClienteInterno`. Para funcionar em DEV e PROD (onde os IDs diferem), ele resolve **pelo CNPJ** `04.248.189/0001-97`, com o id `1717` (dev) só como último recurso; dá para fixar por `SUITE360_CLIENTE_INTERNO_ID`.
  - **Ligação externa** → por telefone (`resolverClientePorTelefone`): varia o número (com/sem DDI 55, últimos 8/9 dígitos) e busca em `/whatsapp/contatos`; só resolve sozinho com **exatamente um** cliente e confiança **alta**. Se o telefone **não** resolver, tenta pelo **nome/CNPJ que a IA captou na conversa** (`resolverClientePorMencao`) — e só aceita se houver **um único** match forte (nunca chuta o cliente errado). Ligação sem número vai direto para essa tentativa.
    - **Na ligação feita por nós**, o número do cliente é o `callee` do relatório do GoTo. O `number` é o do **escritório**, e até 2026-12-24 era ele que ia para a busca e para a linha "Telefone do cliente". Isso vem da documentação do GoTo e falta conferir numa ligação real: no log `[goto:externo]`, o discado (`dialString`) e o do relatório (`numExtReport`) têm que ser o mesmo telefone, ainda que em formatos diferentes. Se `numExtReport` vier `-`, o GoTo não mandou o `callee`.
  - **Chat do Google** → pela empresa que a IA citou (`resolverClientePorMencao`). Desde 2026-10-20, se a IA marcar a conversa como **assunto interno** e **não citar empresa** (colega pedindo ajuda ao suporte), usa o **cliente do escritório** (`resolverClienteInterno`, `via: "padrao_interno"`), como a ligação interna. Com empresa citada que não casou no cadastro, fica vazio.
- **Assunto** (tipo de apontamento) — a **IA escolhe da lista real de assuntos do Suite**: o backend busca os tipos ativos (`buscarTipos()`) e os envia no prompt; a IA, **com base no que foi dito**, devolve o `assunto_escolhido` (id + nome) copiado da lista. O backend valida que o id existe na lista (`fonte: "ia"`). Se a IA não escolher nada (ou a lista falhar), cai no antigo match textual `resolverAssuntoPorTexto` (sobreposição de palavras); nunca "chuta".
- **Setor** — **pelo nome do usuário do GoTo** (`resolverSetorPorNomeUsuario`). O nome vem como `"NOME - SETOR"`. Em ligação **interna** usa quem ligou; em **externa** usa o atendente do escritório. O departamento vira setor do Suite via um **mapa de aliases** (`aliasesSetor()`): **tudo que é tecnologia** (desenvolvimento/TI/infra/hardware...) → **Suporte**; `ed. financeira` → `Educação Financeira`; `legalização` → `Regularização Fiscal`. Dá pra estender por `SUITE360_SETOR_ALIASES`.
- **Executor** — `resolverExecutorPorNome`: tira o `" - SETOR"` do nome e busca em `/usuarios?ativo=1&q=`. Desde 2026-08-21 o modal também oferece **escolher outra pessoa**, resolvida pelo próprio Suite (`GET /chamados/preview-executor`, consultado antes de enviar para evitar 422); o dropdown lista direto as pessoas do setor. A opção **responsável da empresa no setor** foi retirada do app em 2026-08-24 (abria mais um input e quase nunca era usada), mas o backend **continua suportando** `RESPONSAVEL_SETOR_EMPRESA` — reintroduzir é só devolver a opção na interface. O padrão continua sendo quem clicou.
- **Campos novos sugeridos pela IA** (`services/chamadoRefs.ts`) — título (já existia e era descartado), competência, prioridade, "já resolvido" (vira o `finaliza_apontamento`), chamado interno, setores adicionais e pessoas mencionadas. Pessoas vêm como **nome** (201 usuários não cabem no prompt) e são resolvidas contra a lista completa, aceitando só match exato e único. Tudo chega ao modal em `refs`, para o humano confirmar.
  - **Datas relativas:** o prompt injeta o dia da semana de hoje **e uma tabela dos próximos 7 dias**. Não é redundância: com só a data, o modelo resolveu "até sexta" para um domingo.
- **Origem** — `resolverOrigem`: prefere "Telefone"/"Ligação".
- **Data/hora e duração** — de `callCreated`/`callEnded` do relatório (não de `startTime`/`duration`, que não existem nesse relatório).

Os IDs fixos (`SUITE360_*_ID`) têm **prioridade**: se preenchidos, fixam o valor e pulam o lookup.

### Trecho principal da gravação (ligação transferida)

Uma ligação transferida é gravada em **vários trechos** — um por perna da chamada
("legs"). Até 2026-08-24 o preview transcrevia todos e concatenava com
`--- Trecho i/N ---`, pagando IA por perna; as pernas curtas ("vou te passar pro
fiscal") ainda sujavam o resumo. Agora transcreve **só o principal**.

A leitura do relatório (`extractRecordings`, em `services/gotoApi.ts`) preserva o
objeto inteiro de cada gravação e o participante dono — antes guardava só
`rec.id`, e era por isso que não dava para identificar a transferência: a
informação vinha no relatório e era descartada na leitura.

Escolha em cascata (`escolherTrechoPeloRelatorio` + `escolherTrechoPrincipal`):

1. trecho único;
2. `primary`/`isPrimary`/`main`/`isMain` marcado (e só um);
3. maior duração informada — segundos, milissegundos ou diferença de timestamps;
4. maior arquivo baixado (`fs.stat`), quando o relatório não decide ou empata.

Só o passo 4 baixa áudio, e ele reaproveita os downloads para a transcrição,
apagando os que não venceram. Se o principal vier sem fala (`AUDIO_SEM_FALA`),
`transcreverAlternativos` tenta os demais do maior para o menor.

**Cada preview loga qual critério venceu e o que veio em cada trecho**
(`descreverTrechos`: ramal, duração, fonte da duração e as chaves cruas). Os
campos que a conta real devolve não são documentados publicamente pelo GoTo — o
log é o que permite afinar `CAMPOS_DURACAO_*` / `CAMPOS_PRINCIPAL` sem chute.

A nota da gravação passou a descrever a **cadeia de atendimento** (`#1 ANA -
SUPORTE (ramal 101, 12s) -> #2 BRUNO - FISCAL (ramal 205, 8m 32s) [transcrito]`),
que é onde a transferência fica visível para quem lê o chamado — de graça, porque
sai do mesmo relatório.

O índice escolhido vai para o app (`chamada.trechoPrincipal`) e para o Redis
(`goto:trechoprincipal:<conv>`, 30 dias). O player pede `i=principal` e o backend
resolve; senão o áudio ouvido não bateria com o texto do chamado. Respostas
trazem `X-Recording-Count`, `X-Recording-Main` e `X-Recording-Index`.

> **Cache:** `PreviewCacheDados.estrategiaVersao` (`TRECHO_ESTRATEGIA_VERSAO`) é
> separada do `promptVersion` porque muda por outro motivo. Sem ela, as ligações
> processadas nas últimas 48 h continuariam devolvendo o texto concatenado antigo.

### Quem atendeu a ligação (e quem só ouviu tocar)

Numa fila ou transferência o telefone toca para várias pessoas. Até 2026-08-24
**todas** entravam como atendentes do chamado — inclusive quem não atendeu.

A fonte da verdade é **`report.callStates`**, e não `report.participants` — em
dois sentidos, os dois confirmados em relatórios reais desta conta.

**1. `participants` está INCOMPLETO.** Numa fila real com transferência (9 ramais
tocando), três pessoas atenderam e **duas delas não constavam em
`report.participants`** — inclusive quem atendeu primeiro e transferiu, e ambas
com gravação. Elas existiam apenas dentro de `report.callStates`. Por isso
`participantesDoRelatorio()` (em `services/gotoApi.ts`) une as duas fontes,
deduplicando por id do participante e acumulando gravações e status. Ler só a
lista declarada perdia atendentes **e gravações**: nessa ligação o sistema
enxergava 1 trecho de áudio quando existiam 3.

Quando faltam na lista, o cliente e quem ligou também são procurados nos eventos:

- **O cliente** (`acharNumeroDeFora()`). Sem ele, a ligação passava por interna: na
  que nós fizemos ninguém era avisado, e o chamado sairia no nome do próprio
  escritório. O tipo `PHONE_NUMBER_UNKNOWN`, que o GoTo usa quando não informa o
  nosso número, caía no mesmo erro. O celular que só tocou junto numa interna não
  conta como cliente.
- **Quem ligou**, na interna. Sem isso ele passava por atendente, e a ligação que
  ninguém atendeu gerava aviso.

Num relatório real só vimos faltar atendentes. Estes dois casos são prevenção.

> **A `direction` não separa interna de externa.** O texto da documentação diz que
> `INBOUND` é a ligação que começou fora, mas o exemplo de *Device Forwarding* é
> entre ramais e vem como `INBOUND`. Quem decide é haver um número de fora.

**2. `participants` não tem os campos de atendimento.** Os objetos só trazem
`id`, `originator`, `legId` e `transcripts` — **não existe** `duration`,
`hangupCause` nem horário de atendimento por participante. Já `callStates` é uma
linha do tempo (`STARTING` / `ACTIVE` / `ENDING`) onde cada participante aparece
com `status.value`: `RINGING`, `CONNECTED` ou `DISCONNECTING`. Quem chega a
`CONNECTED` atendeu; quem só tem `RINGING`/`DISCONNECTING`, não.

`statusDosParticipantes()` cruza os dois pelo `id` do participante, e
`decidirAtendeu()` usa isso antes de qualquer heurística. As antigas (gravação,
duração, `hangupCause`) ficaram como reserva, para o caso de a conta passar a
devolver esses campos.

> **Pegadinha do mesmo ramal duas vezes.** Um ramal aparece uma vez **por
> dispositivo** (app web e softphone, por exemplo). Numa ligação real do ramal
> 252, a entrada do `webcalls.integrator` só tocou e a do `goto.clients`
> atendeu. O `dedupRamal` ficava com a primeira e concluía "não atendeu" para
> quem tinha atendido — hoje ele escolhe, entre as entradas do mesmo ramal, a de
> melhor evidência (atendeu > indefinido > não atendeu; gravação desempata).

Duas travas: se o filtro deixaria a lista vazia, devolve todos (chamado sem
atendente é pior que um atendente a mais); e o `caller` reaproveita a linha já
analisada, senão quem liga sai sempre como "sem evidência" no log.

**O aviso de ligação encerrada não usa a primeira trava.** Ela serve ao chamado.
No aviso, fazia a fila inteira receber a ligação que ninguém atendeu, e o "Abrir
chamado" dela acaba em erro: sem atendimento não há gravação. Quem decide é
`quemAvisar()`: só fica de fora o ramal com prova de que o telefone apenas
tocou. Sem evidência, o aviso sai; e, se ninguém consta como atendido, sai também
para quem tem trecho gravado. O log `[goto:route]` traz em `provas=[...]` a prova
de cada ramal de `answerers` e termina em `ninguem atendeu, aviso nao enviado`
quando nada é publicado.

Na interna, quem ligou é avisado primeiro, e quem atendeu, 25 s depois, se o
chamado ainda não foi aberto. Se o Redis não responder a essa pergunta, o segundo
aviso sai assim mesmo.

**Na ligação que nós fazemos, quem decide é o cliente.** O ramal de quem liga já
fica `CONNECTED` com o telefone do cliente ainda em `RINGING` (exemplos de Call
Events na documentação do GoTo), então o status do ramal não prova conversa. Na
saída, `analisarChamada()` devolve `cliente`, com o que o número de fora teve em
`callStates`, e o aviso não sai se ele só tocou. O log mostra em `cliente=[...]`.
Exceção: dois ramais conectados conversaram entre si, como na interna que também
chama o celular da pessoa, e aí o aviso sai. A caixa postal da operadora atende a
ligação, então conta como atendida. O `callerOutcome` do GoTo não serve aqui: ele
só existe no `report-summaries`, não no relatório completo.

**Em dois casos "só tocou" não prova nada**, e o aviso volta a usar a lista do
chamado, com a trava:

- **Relatório cortado.** O GoTo guarda até 250 eventos por ligação e descarta os
  seguintes. Numa fila que toca muito tempo, o atendimento pode ser um dos
  descartados. A marca (`metadata.truncated`) vem só no evento `ENDING`, não no
  relatório. No log: `relatorio cortado`.
- **Entrada atendida num número de fora**, como no desvio para o celular. Quem
  conecta é o celular, e o ramal aparece só tocando. No log: `atendida em numero
  de fora`. O GoTo não documenta esse formato: a regra vem da definição de
  `originator` (quem ligou tem o `id` igual a ele) e falta conferir numa ligação
  real.

Cada preview com mais de um ramal registra a decisão e a prova:

```
[suite360:preview] req=… atendimento: 525(TAINA ALVES - CONTABIL)=ATENDEU[status CONNECTED]
                   252(GABRIEL LOHAN - TECNOLOGIA)=ATENDEU[status CONNECTED]
```

Os atendentes (só eles) viram **usuários vinculados** do chamado, antes dos
nomes que a IA citou — o nome vem como `"ANA - SUPORTE"` e o sufixo do setor é
removido (`nomeSemSetor`) para casar com o cadastro do Suite. O limite de nomes
resolvidos subiu de 5 para 12: era 5 porque a única origem era a IA, e uma fila
com transferência estoura isso em silêncio.

**Quem abre o chamado** (o executor do perfil, ou do GoTo em ligação) entra em
primeiro lugar nos vinculados, em todas as origens (`incluirQuemAbre` em
`chamadoRefs.ts`). Vai pela prévia, não só no envio: aparece como chip no
formulário e pode ser removido, sem versão nova do app. Se já estava entre os
atendentes, só sobe para a frente. Executor vindo de env (`SUITE360_EXECUTOR_ID`)
não entra — é conta genérica e ficaria vinculada em todo chamado.

### Usuários por setor (filtro do modal)

`buscarUsuarios(q, setores)` aceita **vários** setores. A API do Suite só filtra
por um (`setor_id` escalar), então: um setor → delega à API; vários → busca a
lista completa (`suiteGetTodos` já pagina) e faz a **união** local.
`setorDoUsuario` lê o array inteiro `u.setores[]` — antes lia só `[0]`, e quem
estava em dois setores só era encontrado pelo primeiro. Sem setor → sem filtro.
Se o filtro esvaziar a lista, devolve todos com `filtradoPorSetor: false`:
dropdown vazio sem explicação trava o modal.

O controller aceita `setorId=6` ou `setorIds=6,4`.

### Seleção do provider de transcrição

`TRANSCRICAO_PROVIDER` força `whisper` ou `gemini`. Se vazio: **Gemini quando na Vercel** (`VERCEL` setado), **Whisper localmente**.

---

## 7. Custos (Gemini e infraestrutura)

O único custo que **varia com o uso** é a **API do Gemini** (transcrição + resumo). As demais peças (Vercel, Upstash, Ably) ficam, para este volume, na faixa gratuita; GoTo e Suite são produtos que a empresa já paga por outros motivos.

### 7.1 Tabela de preços do Gemini

Valores em **USD por 1 milhão de tokens**, exatamente como estão no código (`src/services/pricing.ts`). Modelo fora da tabela usa o preço do `gemini-2.5-flash`.

| Modelo                             | Entrada (input)         | Saída (output) |
| ---------------------------------- | ----------------------- | --------------- |
| `gemini-2.5-pro` *(padrão da transcrição)* | US$ 1,25 | US$ 10,00 | |
| `gemini-2.5-flash` *(padrão do resumo)* | US$ 0,30 | US$ 2,50   |                 |
| `gemini-2.5-flash-lite`          | US$ 0,10 | US$ 0,40   |                 |
| `gemini-2.0-flash`               | US$ 0,10 | US$ 0,40   |                 |
| `gemini-1.5-flash`               | US$ 0,075 | US$ 0,30  |                 |
| `gemini-1.5-flash-8b`            | US$ 0,0375 | US$ 0,15 |                 |
| `gemini-1.5-pro`                 | US$ 1,25 | US$ 5,00   |                 |
| `gemini-1.0-pro`                 | US$ 0,50 | US$ 1,50   |                 |

> ⚠️ **Estes são valores de referência embutidos no código** — confirme os preços atuais em https://ai.google.dev/gemini-api/docs/pricing e ajuste a tabela em `pricing.ts` se mudarem. A conversão para BRL usa o fechamento USD→BRL de cada dia; hoje (e dia sem fechamento gravado) usa a cotação ao vivo (cache de 6h; fallback `GEMINI_USD_BRL`, padrão R$ 5,40).
>
> A fórmula usada (`custoUsd`): `custo = (tokens_entrada/1M × preço_entrada) + (tokens_saída/1M × preço_saída)`.

**Claude Haiku 5.5 (resumo)** — preço oficial conferido em 19/10/2026 ([pricing](https://platform.claude.com/docs/en/about-claude/pricing); depois disso o backend confere `claude.com/pricing` todo dia e usa o preço de cada dia — ver "Claude" na seção 5): US$ 0,10 de entrada e US$ 0,50 de saída por 1M de tokens quando o prompt tem até 100 mil tokens. Acima disso a chamada inteira custa US$ 0,50 / US$ 2,50 e é gravada como `claude-haiku-5-5-acima-100k`, para o custo continuar exato. Os tokens vêm do `usage` da própria resposta; o thinking já está somado na saída. O uso é gravado antes de validar a resposta, porque a Anthropic cobra também as respostas recusadas ou cortadas. No teste de 19/10/2026 um resumo saiu por ~US$ 0,001, contra ~US$ 0,0017 do `gemini-2.5-flash`.

### 7.2 Estimativa por ligação (ordem de grandeza)

Uma ligação gera **duas** chamadas ao Gemini: transcrever o áudio e resumir a transcrição. O áudio é tokenizado a **~32 tokens por segundo** (referência do Gemini). Exemplo para uma **ligação de ~5 minutos** com o modelo padrão `gemini-2.5-flash`:

| Etapa                                                  | Tokens entrada | Tokens saída | Custo aprox.                      |
| ------------------------------------------------------ | -------------- | ------------- | --------------------------------- |
| Transcrição (áudio 5 min ≈ 9.600 tok + saída SRT) | ~9.600         | ~1.500        | ~US$ 0,0066                       |
| Resumo (transcrição + prompt → JSON)                | ~2.500         | ~600          | ~US$ 0,0023                       |
| **Total por ligação**                          |                |               | **~US$ 0,009 ≈ R$ 0,05** |

Ou seja, **na casa de centavos de real por ligação** de poucos minutos. Projeção grosseira: **1.000 ligações/mês ≈ US$ 9 ≈ R$ 50/mês** só de Gemini. Ligações mais longas custam proporcionalmente mais (o áudio domina o custo de entrada da transcrição).

> Estes números são **estimativas** — o custo real depende da duração de cada ligação, do tamanho da transcrição e do modelo escolhido. O **valor de verdade** você vê no painel `/admin`, que soma os tokens realmente gastos (gravados no Redis por `usage.ts`) e converte para BRL.

### 7.3 Como reduzir custo

- Use `gemini-2.5-flash-lite` (ou `2.0-flash`) para transcrição/resumo quando aceitável — **~3× a 6× mais barato** que o `2.5-flash` na saída.
- Mantenha `GEMINI_THINKING_BUDGET=0` (já é o padrão) para desligar o "thinking" nos modelos 2.x/1.5 — a 1ª tentativa do resumo já roda com thinking desligado.
- O guard de transcrição vazia evita chamar o modelo quando não há áudio útil.

### 7.4 Custos de infraestrutura (faixa gratuita → escalação)

Hoje, no volume atual, quase tudo cabe na **faixa gratuita**. A tabela abaixo mostra o **próximo degrau pago** de cada serviço — quanto custaria e **o que dispara** a cobrança — para você projetar a escalação.

| Serviço                            | Papel                                                          | Faixa gratuita (hoje)                                                       | Próximo degrau pago                                                                                     | O que dispara a cobrança                                                                                              |
| ----------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Vercel**                    | Hospeda o backend serverless                                   | Plano**Hobby** (grátis)                                              | **Pro ≈ US$ 20/mês por membro** (~R$ 108)                                                            | Uso comercial, mais execuções/banda, limites de função maiores.                                                    |
| **Upstash Redis / Vercel KV** | Tokens GoTo, fila de eventos, idempotência, contadores de uso | ~500 mil comandos/mês, 256 MB (grátis)                                    | **Pay-as-you-go: ~US$ 0,20 por 100 mil comandos**; plano fixo ~**US$ 10/mês** (limites maiores) | Nº de comandos Redis/mês e armazenamento. Cada ligação faz poucos comandos → escala devagar.                      |
| **Ably**                      | Push em tempo real por ramal                                   | ~6 milhões de mensagens/mês, ~200 conexões/canais simultâneos (grátis) | **Standard ≈ US$ 30/mês** base + uso (~R$ 160)                                                       | Nº de mensagens/mês e de conexões simultâneas (1 por ramal ativo).                                                 |
| **GoTo Connect**              | Telefonia + eventos de ligação                               | — (produto já pago)                                                       | — (produto já pago)                                                                                    | Nº de ramais/licenças. A**integração** não cobra à parte; o custo é o da telefonia que a empresa já tem. |
| **Suite360 / SuiteWeb**       | Sistema de chamados                                            | — (interno)                                                                | Sem custo por chamado via API                                                                            | Interno da empresa; criar chamado pela API não adiciona custo.                                                        |

> ⚠️ **Valores de referência (mudam com frequência).** Confirme no pricing oficial de cada serviço: [Vercel](https://vercel.com/pricing), [Upstash](https://upstash.com/pricing), [Ably](https://ably.com/pricing), [GoTo](https://www.goto.com/connect/pricing). O câmbio usado nas conversões em R$ foi ~R$ 5,40/US$.

**Cenário de escalação (estimativa somando tudo, por mês):**

| Volume                  | Gemini                 | Infra (Vercel+Upstash+Ably)                                                                    | Total aprox. (fora GoTo/telefonia) |
| ----------------------- | ---------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------- |
| ~1.000 ligações/mês  | ~US$ 9 (~R$ 50)      | **US$ 0** (tudo grátis) | **~R$ 50/mês**                                             |                                    |
| ~10.000 ligações/mês | ~US$ 90 (~R$ 490)    | provavelmente ainda grátis, ou ~US$ 10–20 se estourar Upstash/Ably | **~R$ 500–600/mês** |                                    |
| ~50.000 ligações/mês | ~US$ 450 (~R$ 2.430) | ~US$ 20 (Vercel Pro) + ~US$ 10–30 (Upstash) + ~US$ 30 (Ably) | **~R$ 2.700–2.900/mês**  |                                    |

> O **Gemini domina o custo variável** — a infraestrutura só vira despesa relevante em volume alto. GoTo (telefonia) fica de fora por ser custo que a empresa já paga independentemente desta integração.

---

## 8. Variáveis de ambiente (explicação de cada chave)

> O código **não** tem um módulo central de config — cada service lê `process.env` direto. A tabela abaixo cobre **todas** as chaves que o código realmente lê. Um `.env.example` pronto para copiar está na raiz do projeto.
>
> Legenda: **🔒 = segredo** (nunca commitar/expor) · **Obrig.** = quebra sem ela · **Opc.** = tem default no código.

### IA / Claude

| Chave                         | Para que serve                                                                                          | Obrig./Opc. (default)                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `ANTHROPIC_API_KEY` 🔒        | Chave da Anthropic. Com ela o **resumo** é feito pelo Claude Haiku 5.5 e o Gemini vira reserva.          | Opc. — vazia = resumo só no Gemini.                    |
| `CLAUDE_CREDITO_MENSAL_USD`   | Franquia mensal de crédito da Anthropic, usada no **saldo estimado** do cartão "Claude" do `/admin`.    | Opc. (`200`)                                           |

### IA / Gemini

| Chave                                        | Para que serve                                                                    | Obrig./Opc. (default)                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY` 🔒                        | Chave da API Gemini (transcrição + reserva do resumo).                          | **Obrig.** — sem ela, toda chamada ao Gemini falha com `GEMINI_API_KEY_MISSING`. |
| `GOOGLE_API_KEY` 🔒                        | Alias de fallback: usado se`GEMINI_API_KEY` estiver vazia.                      | Opc.                                                                                      |
| `GEMINI_MODEL`                             | Modelo do Gemini para o**resumo**.                                          | Opc. (`gemini-2.5-flash`)                                                               |
| `GEMINI_TRANSCRIPTION_MODEL`               | Modelo do Gemini para a**transcrição** (2.5-pro = mais preciso com nomes). | Opc. (`gemini-2.5-pro`)                                                               |
| `GEMINI_TRANSCRIPTION_FALLBACK_MODELS`     | Modelos de fallback (separados por vírgula) se o principal ficar indisponível.  | Opc. (`gemini-2.5-flash-lite`)                                                          |
| `GEMINI_TRANSCRIPTION_RETRY_ATTEMPTS`      | Nº de retries em erro transitório na transcrição.                             | Opc. (`4`)                                                                              |
| `GEMINI_TRANSCRIPTION_RETRY_BASE_DELAY_MS` | Delay base do backoff entre retries.                                              | Opc. (`800`)                                                                            |
| `GEMINI_THINKING_LEVEL`                    | Nível de "thinking" para modelos Gemini 3 (não dá pra desligar; mín.`low`). | Opc. (`low`)                                                                            |
| `GEMINI_THINKING_BUDGET`                   | Budget de thinking para modelos 2.x/1.5 —**`0` desliga** (economia).     | Opc. (`0`)                                                                              |
| `GEMINI_USD_BRL`                           | Câmbio USD→BRL de fallback no painel de custos.                                 | Opc. (`5.4`)                                                                            |

### Transcrição / Whisper

| Chave                    | Para que serve                                                            | Obrig./Opc. (default)        |
| ------------------------ | ------------------------------------------------------------------------- | ---------------------------- |
| `TRANSCRICAO_PROVIDER` | Força`whisper` ou `gemini`. Vazio = Gemini na Vercel, Whisper local. | Opc. (vazio → auto)         |
| `WHISPER_MODEL`        | Modelo do Whisper local (`nodejs-whisper`).                             | Opc. (`base`)              |
| `DEFAULT_AUDIO_FILE`   | Nome de arquivo de áudio padrão quando nenhum é informado.             | Opc. (`audio_reuniao.WAV`) |
| `UPLOAD_DIR`           | Pasta de uploads (absoluta ou relativa à raiz). Fallback: tmp do SO.     | Opc. (`uploads`)           |

### Servidor

| Chave    | Para que serve                         | Obrig./Opc. (default) |
| -------- | -------------------------------------- | --------------------- |
| `PORT` | Porta HTTP local (ignorada na Vercel). | Opc. (`3000`)       |

### GoTo Connect

| Chave                     | Para que serve                                                                 | Obrig./Opc. (default)                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `GOTO_CLIENT_ID` 🔒     | Client id do app GoTo (Basic auth + URL de authorize).                         | **Obrig.** para OAuth.                                                                                            |
| `GOTO_CLIENT_SECRET` 🔒 | Client secret do app GoTo.                                                     | **Obrig.** para OAuth.                                                                                            |
| `GOTO_REDIRECT_URI`     | Redirect URI cadastrada no app (deve bater exatamente).                        | **Obrig.** para OAuth.                                                                                            |
| `GOTO_WEBHOOK_TOKEN` 🔒 | Segredo que compõe a URL de`/goto/webhook/:token` e `/goto/setup/:token`. | **Efetivamente obrig.** — se vazio, esses endpoints respondem **404** (desativados) e nenhum evento chega. |
| `GOTO_REFRESH_TOKEN` 🔒 | Semente do refresh token (evita refazer OAuth interativo).                     | Opc. (se não, precisa do fluxo OAuth).                                                                                 |
| `GOTO_ACCOUNT_KEY`      | accountKey do super-admin; se vazio, resolve via`/me` e cacheia.             | Opc.                                                                                                                    |
| `GOTO_CHANNEL_NICKNAME` | Apelido do canal de notificação do webhook.                                  | Opc. (`conversor-call-events`)                                                                                        |
| `GOTO_PUBLIC_BASE`      | Base pública do backend para montar a URL do webhook.                         | Opc. (`https://backend-conversor.vercel.app`)                                                                         |
| `GOTO_AUTH_BASE`        | Base do OAuth do GoTo.                                                         | Opc. (`https://authentication.logmeininc.com`)                                                                        |
| `GOTO_API_BASE`         | Base da REST do GoTo.                                                          | Opc. (`https://api.goto.com`)                                                                                         |
| `GOTO_OAUTH_STATE`      | Valor fixo de`state` no OAuth; se vazio, gera UUID aleatório.               | Opc.                                                                                                                    |

### Ably

| Chave               | Para que serve                                                          | Obrig./Opc. (default)                                                                            |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ABLY_API_KEY` 🔒 | Root key do Ably (só no backend; emite tokens temporários por ramal). | Opc. no geral, mas**obrigatória para o push em tempo real**. Vazia → realtime desligado. |

### Storage (Upstash Redis / Vercel KV)

| Chave                           | Para que serve                                              | Obrig./Opc.                                     |
| ------------------------------- | ----------------------------------------------------------- | ----------------------------------------------- |
| `UPSTASH_REDIS_REST_URL`      | URL REST do Redis (token store, dedup, uso, idempotência). | Opc. no código,**obrig. em produção**. |
| `UPSTASH_REDIS_REST_TOKEN` 🔒 | Token REST do Redis.                                        | Idem.                                           |
| `KV_REST_API_URL`             | Alias da integração KV da Vercel (fallback da URL acima). | Opc.                                            |
| `KV_REST_API_TOKEN` 🔒        | Alias da integração KV da Vercel (fallback do token).     | Opc.                                            |
| `SUPABASE_URL`                | URL do projeto Supabase da triagem de e-mails (`https://<id>.supabase.co`). | Obrig. para a triagem.            |
| `SUPABASE_SECRET_KEY` 🔒      | Chave secreta (`sb_secret_...`): lê e grava tudo no banco, só no backend.   | Idem.                             |

> Se **nenhum** estiver setado, o backend usa memória volátil: **não persiste** entre invocações serverless (quebra persistência, não a inicialização).

### Auth / Admin

| Chave                 | Para que serve                                                                                                             | Obrig./Opc. (default)                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `API_AUTH_TOKEN` 🔒 | Se definido, exige o header`x-app-token` igual a este valor em todas as rotas (exceto webhook/oauth/setup/admin/health). | Opc. (vazio =**auth dormante**, API aberta).                                                                         |
| `ADMIN_PASSWORD` 🔒 | Senha do painel`/admin`.                                                                                                 | Opc. —**⚠️ tem fallback embutido `Contas@2074`**, então o painel nunca fica realmente fechado (ver seção 8). |

### Suite360 / SuiteWeb

| Chave                            | Para que serve                                                                                  | Obrig./Opc. (default)                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `SUITE360_BASE_URL`            | Base da API pública v1 (barras finais são removidas).                                         | Opc. (`https://suiteweb.contasnet.com.br/api/public/v1`)               |
| `SUITE360_API_KEY` 🔒          | Chave da API Suite.                                                                             | **Obrig.** para chamadas reais (senão `SUITE_API_KEY_MISSING`). |
| `SUITEWEB_API_KEY` 🔒          | Alias de fallback da chave acima.                                                               | Opc.                                                                     |
| `SUITE360_DRY_RUN`             | `1` simula o `POST /chamados`; `0/false/no/off` cria de verdade.                          | Opc. (`1` = simula).                                                   |
| `SUITE360_TIPO_APONTAMENTO_ID` | ID fixo do "tipo/assunto"; se vazio, resolve por texto.                                         | Opc.                                                                     |
| `SUITE360_ORIGEM_ID`           | ID fixo de origem; se vazio, resolve por lookup.                                                | Opc.                                                                     |
| `SUITE360_SETOR_ID`            | ID fixo de setor; se vazio, resolve pelo nome do usuário.                                      | Opc.                                                                     |
| `SUITE360_EXECUTOR_ID`         | ID fixo de executor; se vazio, resolve por nome.                                                | Opc.                                                                     |
| `SUITE360_CLIENTE_INTERNO_ID`  | Cliente padrão das ligações **internas** (o próprio escritório). Se vazio, resolve pelo CNPJ da CONTAS (04.248.189/0001-97), com id `1717` como último recurso. | Opc. |
| `SUITE360_SETOR_NOME`          | Nome usado no lookup automático de setor.                                                      | Opc.                                                                     |
| `SUITE360_EXECUTOR_Q`          | Query usada no lookup automático de executor.                                                  | Opc.                                                                     |
| `SUITE360_SETOR_ALIASES`       | Pares extra`departamento=Setor` (separados por `;` ou nova linha) somados ao mapa embutido. | Opc.                                                                     |

### Injetadas pela plataforma (não são config do app)

| Chave                      | Origem             | Efeito                                                                                                                  |
| -------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `VERCEL`                 | Setada pela Vercel | Presença → transcrição usa Gemini (Whisper não roda em serverless).                                                |
| `LOCALAPPDATA`, `PATH` | Windows/SO         | Usadas para localizar o ffmpeg local (o código chega a**acrescentar** a pasta do ffmpeg ao `PATH` em runtime). |

---

## 9. Segurança — pontos de atenção

> Levantados na leitura do código; recomendo tratar antes do go-live definitivo.

- **`ADMIN_PASSWORD` tem fallback embutido `Contas@2074`.** Se a env não for definida, o painel `/admin/uso` aceita essa senha padrão. **Defina uma senha forte em produção.**
- **`API_AUTH_TOKEN` vazio = API totalmente aberta.** A auth por `x-app-token` fica dormante. Só ative **depois** que todas as máquinas já rodam a v1.0.0 do desktop (senão apps antigos tomam 401). O valor tem que ser o **mesmo** no backend (`API_AUTH_TOKEN`) e no build do desktop (`DESKTOP_API_TOKEN`).
- **`GOTO_WEBHOOK_TOKEN` vazio = webhook/setup em 404 silencioso.** O sistema fica "mudo" para eventos do GoTo sem erro aparente. Trate como obrigatório.
- **CORS é `*`.** Aberto para qualquer origem — a proteção real é o `x-app-token`. Faz sentido para o desktop, mas tenha ciência.
- **O `.env` real está presente no disco do projeto** (git-ignored). Trate como segredo local.
- **Rotacionar chaves** antes da produção (Suite prod+dev, Gemini, GoTo, Ably) — várias foram trocadas/expostas durante o desenvolvimento.
- **DEV do Suite (`10.10.1.183`) nunca vai na Vercel** (IP interno inalcançável); é só para teste local.

---

## 10. Erros e como são tratados

O `errorHandler` (global, sempre por último) padroniza toda resposta de erro:

```json
{ "ok": false, "error": { "code": "ALGUM_CODIGO", "message": "texto", "details": { } } }
```

Casos especiais tratados:

- Multer `LIMIT_FILE_SIZE` → **413**; outros erros de multer → **400**.
- JSON malformado (`entity.parse.failed`) → **400 `INVALID_JSON`**.
- Body grande demais (`entity.too.large`) → **413**.
- Rota inexistente → **404 `ROUTE_NOT_FOUND`** (via `notFoundHandler`).
- 5xx são logados no servidor.

Códigos que o **desktop** entende e traduz para o usuário: `CHAMADO_EM_CRIACAO`, `RECORDING_NOT_FOUND`/`RECORDING_NOT_READY`, `REPORT_NOT_READY`, `SUITE_API_KEY_INVALID`/`SUITE_API_KEY_MISSING`, `SUITE_VALIDATION`, `SUITE_RATE_LIMITED`, `SUITE_NOT_FOUND`, `SUITE_UNREACHABLE`, `GEMINI_QUOTA_EXCEEDED`, `APP_UNAUTHORIZED`, além dos fallbacks 401/5xx.

---

*Este documento reflete o código em `src/`. Ao mudar rotas, resolvers ou variáveis de ambiente, atualize as seções 4, 6 e 7 e o `.env.example`.*

---

## Integração Google Chat (chamados a partir de conversas do Chat)

Espelha a integração do Gmail: mesma conta Google, mesmo cliente OAuth, mesmo modal
de revisão no app. O que muda são os escopos e a fonte do conteúdo.

### Como o usuário usa

1. No **Google Chat**, ele move a conversa para a seção **Chamado** (três pontinhos →
   *Mover para a seção*). A seção é criada automaticamente pelo app no login.
2. Na aba **Chat** do app, a conversa aparece. Ele abre, marca as mensagens por
   checkbox (clique, Shift+clique para intervalo, "Marcar tudo", "Marcar período")
   e clica em **Gerar chamado**.
3. Daí em diante o fluxo é idêntico ao do e-mail: IA resume → modal de revisão →
   `POST /chamados` no Suite360.

A seção do Chat é o análogo exato do marcador `Chamado` do Gmail — inclusive na
implementação (`garantirSecaoChamado` espelha `garantirMarcador`).

### Arquivos

| Arquivo | Papel |
|---|---|
| `src/services/chatApi.ts` | Cliente REST do Google Chat: seção, espaços, mensagens, membros, texto para a IA, chave de idempotência |
| `src/services/chatRateLimit.ts` | Fila por espaço (token bucket no Redis) + single-flight |
| `src/controllers/chat.controller.ts` | `/status`, `/spaces`, `/messages`, `/chamado/preview`, `/chamado/criar` |
| `src/services/googleConta.ts` | `resolverContaGoogle`, compartilhado com o Gmail |
| `src/services/gmailAuth.ts` | `CHAT_SCOPES`, `temEscopoChat`, persistência dos escopos concedidos |

### Endpoints

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/chat/status` | A conta já autorizou o Chat? Devolve também `pageSize` e a URL de reconexão |
| GET | `/api/chat/spaces?fonte=secao\|todas` | Conversas da seção `Chamado` (padrão) ou todas |
| GET | `/api/chat/messages?spaceId=&pageSize=&pageToken=&desde=` | Uma página de mensagens (mais recentes primeiro) + marca `feito`. Cada mensagem traz `anexos` (enviados no Chat) e `drive` (arquivos do Google Drive citados: nome, tipo e link; o conteúdo não é lido, isso exigiria o escopo do Drive) |
| GET | `/api/chat/arquivo?id=` | Bytes de imagem (PNG, JPEG, GIF, WebP, BMP), PDF, vídeo e texto enviados na conversa, para a miniatura e o visualizador da aba Chat. Texto sai sempre como `text/plain` UTF-8. Não depende de seleção; acima de 4 MB responde 413 e a conversa mostra só a etiqueta do anexo (a Vercel corta resposta em 4,5 MB) |
| GET | `/api/chat/arquivo/miniatura?id=` | Resumo pequeno de planilha, Word, PowerPoint e texto para a miniatura (6 linhas × 5 colunas, 600 caracteres, 1º slide com texto; imagem só de documento sem texto, até 300 KB) |
| GET | `/api/chat/arquivo/previa?id=&aba=` | Conversão inteira de planilha, Word e PowerPoint, para abrir grande. O Word sai **formatado** (`html` do mammoth, com cada imagem no lugar; até 3 MB de imagens por causa do teto da Vercel). `/chat/anexo/previa` e `/gmail/anexo/previa` dão o mesmo com `formato=html` (app 1.9.5+); sem ele, texto puro + imagens soltas, como a 1.9.4 espera. O app limpa o `html` por lista fechada antes de pôr na tela |
| POST | `/api/chat/chamado/preview` | Lê a seleção, resume com a IA e devolve **o mesmo shape** do preview de e-mail |
| POST | `/api/chat/chamado/criar` | Cria no Suite360, com idempotência e marca de "chamado gerado" |

### Decisões que valem saber

- **Auth de usuário (3LO), sem bot.** Para leitura, o Google não exige criar um Chat
  app nem preencher a aba "Configuration" — basta habilitar a API e ter o OAuth client.
  Com auth de usuário o critério de acesso é a participação do próprio usuário no espaço.
- **`chat.messages.readonly` é escopo RESTRITO**, mas a tela de consentimento do projeto
  é **Interna**, o que dispensa verificação do Google e avaliação CASA. Mesmo caminho do
  `gmail.modify`, que também é restrito e já roda em produção.
- **Re-consentimento**: ao ligar a integração, toda conta já conectada precisa reconectar
  uma vez. O Gmail continua funcionando enquanto isso. O app detecta pelo
  `/api/chat/status` e mostra a tela de reconexão.
- **A conversa ENTRA na descrição do chamado** (ao contrário do e-mail, onde o corpo é
  descartado). O motivo está no comentário de `montarDescricaoChat` em `suite360.ts`.
- **Cota**: a do projeto (3.000 chamadas/min) sobra folgada; a real é **15 leituras/s por
  espaço**, compartilhada com outros apps. Três camadas protegem: cache de página
  (coalesce vários atendentes na mesma conversa), fila no Redis (`comVagaNoEspaco`,
  teto 12, espera até 4s) e backoff em 429.
- **Não existe "mensagem favoritada" na API do Chat** — não há filtro equivalente a
  estrela. Por isso a seleção é por checkbox.

### Variáveis de ambiente

Todas documentadas no `.env.example`, seção "Integracao Google Chat". As principais:
`CHAT_SCOPES_ENABLED` (rollback de 1 variável), `CHAT_SECAO`, `CHAT_PAGE_SIZE`,
`CHAT_RPS_ESPACO`, `CHAT_MSG_CACHE_TTL_SEG`, `SUITE360_ORIGEM_CHAT_ID`.

---

## Painel do Gmail (complemento do Google Workspace) — PILOTO

A pessoa abre o e-mail no Gmail e clica em **Abrir no app** no painel lateral: o
app desktop dela aparece com a revisão daquele e-mail (o mesmo formulário da aba
E-mails). Se o app não for encontrado, o painel oferece **Revisar aqui no Gmail**,
a revisão completa dentro do próprio painel (descrita abaixo).

### Abrir no app (o caminho principal)

**Por que não revisar no painel:** o Google corta qualquer resposta do painel em
poucos segundos (no teste real de 28/10/2026, 504 já com 8 s de espera), e a IA
leva mais que isso. No painel a pessoa ficava clicando em "Atualizar". O app não
tem esse limite.

1. **O app registra onde está.** Ao assinar o canal do ramal (e ao conectar uma
   conta Google), o app chama `POST /api/gmail/vinculo { profileToken, ramal }`.
   O backend resolve o `profileToken` para a conta e grava
   `addon:gmail:ramal:<conta>` (180 dias).
2. **O painel pede.** "Abrir no app" (`/api/addon/gmail/abrir`) lê esse ramal e
   publica `abrir-email { conta, threadId, messageId }` no canal `ramal:<ramal>`
   do Ably — o mesmo do popup de chamada.
3. **O app abre.** `callWatcher` recebe, o main traz a janela para frente e o
   renderer abre `abrirRevisaoEmail(threadId)`. Antes, confere se a conta ativa é a
   do pedido (máquina compartilhada) e não atropela uma revisão já aberta.

Precisa da versão do app que tem esse "ouvido" (1.7.5+). App antigo, fechado ou com
outra conta ativa: o painel mostra "App não encontrado" ou a pessoa vê o aviso no app.

**Conversa com vários e-mails:** o painel lista cada e-mail (remetente, data e
trecho) com o próprio **Abrir**, e o botão principal vira **Abrir conversa inteira**
— o "Separar mensagens" da aba E-mails, aqui no Gmail. "Abrir" de um e-mail manda
só o `messageId`, e o app abre aquele e-mail sozinho (`abrirRevisaoEmailUnico`). A
lista vem de uma chamada leve ao Gmail (`threads.get?format=metadata`), guardada
por 1 min, com teto de 2,5 s; se falhar ou demorar, o painel mostra só a conversa
inteira. E-mail que já virou chamado sozinho aparece com o protocolo, sem botão.

### O mesmo complemento no Google Chat

Uma instalação só serve ao Gmail e ao Chat. No Chat há dois jeitos de acionar,
configurados na página da Google Chat API no Console (não no `addon/*.json`):

- **Ação de mensagem "Abrir chamado"** (comando id **2**), no menu ⋮ de uma
  mensagem: abre a conversa na aba Chat do app com aquela mensagem já marcada.
- **`/chamado`** (comando id **1**): abre a conversa sem nada marcado.

Os eventos chegam em `POST /api/addon/chat` (`chatAddon.controller.ts`), que acha o
ramal da conta (o mesmo registro do Gmail) e publica `abrir-chat { conta, spaceId,
nome, messageId? }` no Ably. A resposta é uma mensagem **privada** (só quem acionou
vê). Ser adicionado a uma conversa não gera mensagem: seria pública.

Identidade: o token de sistema é conferido como no Gmail. Sem `userIdToken`, vale o
`chat.user.email` do evento — só depois de o token de sistema provar a origem.

Precisa do app 1.7.6+ (o "ouvido" `abrir-chat`). Para o Chat acionar, o app do Chat
precisa estar na conversa: em grupo e espaço ele é adicionado (todos veem); em
conversa a dois, confirmar no primeiro teste.

### Como funciona

- O Google chama `POST /api/addon/gmail/<acao>` e desenha o cartão (JSON) que a
  rota devolve. Ações: `inicio`, `email`, `preparar`, `atualizar`, `editar`,
  `buscar`, `escolher`, `criar`, `feedback`.
- **A resposta é o RenderActions na raiz** (`{ action: ... }`). Com o embrulho
  `{ renderActions: ... }` dos exemplos da documentação, o Gmail recusa.
- **Na revisão, cliente, assunto, executor, setor e origem são linhas com
  "Trocar".** Só o campo aberto mostra busca/lista (`editar` → `buscar` →
  `escolher`); eles não vêm no formulário, mudam só pelo `escolher`.
- **Reaproveita os controllers do Gmail** (`gmailPreviewController`,
  `gmailCriarController`) por um adaptador, sem copiar regra. Idempotência,
  anexos, custo e falhas no `/admin` valem igual.
- **Abrir e-mail não chama IA.** Só o botão *Preparar chamado* chama. Reabrir o
  mesmo e-mail reaproveita a revisão.
- **O Google espera ~30 s.** O preview espera 20 s; se passar disso, segue em
  segundo plano (`waitUntil`) e a tela mostra *Atualizar*.
- **Rascunho no Redis** (`addon:gmail:rasc:<id>`, 6 h): o cartão não guarda nada
  entre um clique e outro, então o que a pessoa escolheu fica lá.
- **Lê o e-mail com os tokens que o app guardou.** A conta Google precisa estar
  conectada no app (aba E-mails); senão o painel pede para conectar.
- **Executor** = usuário do Suite com o mesmo e-mail (só se for único).
  **Setor** = o último usado no painel, ou o único setor da pessoa.
- `?simular=1` na URL: mostra o que iria ao Suite e **não cria nada**. É a
  implantação de teste (`addon/gmail-addon-teste.json`).

**A revisão segue o formulário "Abrir chamado" do app campo a campo**
(`renderer/app-revisao.js`): várias empresas e o modo de criação, setores e
usuários vinculados (com "Todo o setor"), executor entre as pessoas do setor,
competência (sempre o mês corrente), prioridade, prazo (7 dias úteis), visibilidade,
interno (só vai quando alguém decidiu), e-mails de notificação, processos (saem ao
trocar o setor), campos do assunto, regenerar o resumo e o feedback. Mudou o
formulário do app? Confira se o painel precisa acompanhar.

Só não existe a pré-visualização de anexo: o e-mail está aberto ao lado do painel.

Campo de formulário nunca vai em seção recolhida: o Google não garante que o valor
escondido volte no evento. Por isso "Mais opções" fica aberta, e só as seções de
leitura (dados do e-mail, conteúdo, cabeçalho) recolhem.

### Identidade (rotas fora do `x-app-token`)

As rotas ficam antes do `apiRouter` (ver `addon.routes.ts`). Cada pedido prova
duas coisas:

1. **Veio do Google, em nome deste complemento**: o `Authorization` traz um ID
   token da conta de serviço do complemento (`ADDON_SERVICE_ACCOUNT`).
2. **Quem é a pessoa**: o `authorizationEventObject.userIdToken`, com audiência
   `ADDON_OAUTH_CLIENT_ID` e domínio em `ADDON_DOMINIOS`.

Sem as duas variáveis o painel fica **fechado**. Token inválido recebe 401.
A verificação é feita em `googleIdToken.ts` (RS256 com as chaves públicas do
Google, sem biblioteca).

### Arquivos

| Arquivo | Papel |
|---|---|
| `src/controllers/gmailAddon.controller.ts` | Identidade, rascunho, telas e ações |
| `src/services/gmailAddonCards.ts` | JSON dos cartões e leitura do evento do Google |
| `src/services/googleIdToken.ts` | Verificação dos ID tokens do Google |
| `src/routes/addon.routes.ts` | `POST /api/addon/gmail/:acao` |
| `addon/gmail-addon-teste.json` | Implantação de teste (simulação) |
| `addon/gmail-addon.json` | Implantação do piloto |

### Publicar

1. No projeto do Google Cloud do OAuth, habilitar a **Google Workspace Add-ons API**.
2. `gcloud workspace-add-ons get-authorization --project=<projeto>` → copiar
   `serviceAccountEmail` e `oauthClientId` para `ADDON_SERVICE_ACCOUNT` e
   `ADDON_OAUTH_CLIENT_ID` na Vercel. Publicar o backend.
3. Teste (não cria chamado):
   `gcloud workspace-add-ons deployments create abrir-chamado-teste --deployment-file=addon/gmail-addon-teste.json --project=<projeto>`
   e `gcloud workspace-add-ons deployments install abrir-chamado-teste --project=<projeto>`.
   O `install` vale só para a conta de quem rodou.
4. Piloto: o mesmo com `addon/gmail-addon.json` (nome `abrir-chamado`). Para
   instalar para outras pessoas: Marketplace SDK no mesmo projeto, ficha
   **privada** (só a empresa, sem revisão do Google) e o admin instala para um grupo.
5. Mudou o JSON? `gcloud workspace-add-ons deployments replace <nome> --deployment-file=...`.

---

## Foto da conta Google (seletor de contas do app)

O avatar do seletor de contas, no topo do app, mostra a foto da conta Google em vez
da inicial. O app pede `GET /api/gmail/foto?profileToken=` e guarda a resposta junto
da conta.

- **Duas fontes, nesta ordem** (`src/services/googleFoto.ts`):
  1. **Diretório da empresa** (People API `people:searchDirectoryPeople`, escopo
     `directory.readonly`, que o Chat já pede). Serve quem já está conectado, sem
     reconectar. Perfil fora do diretório volta vazio, sem erro.
  2. **`userinfo`** (escopo `profile`, pedido no login desde 09/11/2026). Quem
     conectou antes só ganha esse escopo na próxima conexão.
- **Resposta:** `{ conta, foto, origem }`. `foto` é um data URL (os bytes, 96 px),
  para o app mostrar sem rede e sem mexer na CSP. Sem foto nas duas fontes:
  `foto: null`. O avatar de letra que o Google gera para quem não tem foto
  (`default: true` no diretório) conta como sem foto.
- **Erro em vez de "sem foto"** quando o diretório falha (não 403) e o `userinfo` não
  tem foto: a foto pode existir, e o app tenta de novo depois em vez de guardar o vazio.
- **Só pelo `profileToken`**, sem o `?email=` que as outras rotas do Gmail aceitam:
  com a API aberta, o atalho daria a foto de qualquer conta conectada.
- Só baixa de `*.googleusercontent.com`.

### O que falta a conta liberar (aviso de reconectar)

`GET /api/gmail/permissoes?profileToken=` compara os escopos que o login pede hoje
(`escoposSolicitados`) com os que a conta liberou (`getEscoposConcedidos`, guardado no
Redis a cada login e renovação) e devolve `{ conta, conferido, faltam }`. Cada item de
`faltam` traz `chave`, `nome` ("a sua foto") e `para` ("mostrar a sua foto no app"): o
app mostra esse texto na bolinha do avatar, no menu de contas e na janela de perfil.

- O texto mora em `src/services/googlePermissoes.ts`. Escopo novo no futuro = uma
  linha a mais no mapa `RECURSOS`, sem versão nova do app.
- Escopos desconhecidos (nada no Redis e o `tokeninfo` falhou): `conferido: false`, sem
  `faltam`. Melhor não avisar do que mandar todo mundo reconectar por uma consulta
  que falhou.
- `CHAT_SCOPES_ENABLED=0` tira o Chat da cobrança, como tira do login.
- Só pelo `profileToken`, como a foto.
## A IA lê os anexos (e-mail e Chat)

Desde o prompt `2026-11-09`, o resumo de e-mail e de mensagens do Chat recebe também
os anexos (`src/services/anexosIa.ts`). Antes a IA só via o texto, e o anexo virava
"enviou print do erro".

- **O que é lido:** imagem (PNG, JPEG, WebP) e PDF vão como arquivo, e o Claude
  Haiku 5.5 e o Gemini de reserva leem os dois, inclusive PDF escaneado. Word, Excel,
  CSV e PowerPoint viram texto pelas conversões da prévia (`anexoPrevia.ts`).
  `.txt`, `.xml` (nota fiscal) e `.ofx` entram como texto. Vídeo, áudio e compactado
  não são lidos: vão só pelo nome, e o prompt trata como "só o fato".
- **Tetos** (por causa do preço: acima de 100 mil tokens de entrada a chamada inteira
  do Haiku sai 5× mais cara): até 10 anexos lidos, ~60 mil tokens estimados no total,
  PDF cortado nas 10 primeiras páginas (`pdf-lib`), texto em 15 mil caracteres por
  anexo, imagem até 3,75 MB. O que passa do teto vira "não lido" com o motivo.
- **Sem anexo, o prompt é idêntico ao `2026-10-28`**: o bloco `*** ANEXOS ***` só
  entra quando há anexo.
- **Arquivo recusado pela API** (400) derrubaria o pedido inteiro: o resumo é refeito
  sem os anexos (só pelo nome) e o caso vai para `/admin/erros` (contexto
  `<fonte>:resumo:anexos`).
- **Não entra:** ligação, gravação e o "Revisar aqui no Gmail" do complemento. Neste
  último, o Google corta a resposta em poucos segundos, e baixar anexo não cabe.
- O log (`[anexos-ia]`) traz só contagem e tipo, nunca conteúdo.

## Sugestões de chamado pela caixa do Gmail (triagem) — PILOTO

O app confere a caixa do Gmail a cada ~20 min, em dia útil das 8h às 18h (app 1.9.4;
era a cada 12 min, o dia todo), e mostra no topo da aba E-mails as
conversas que podem virar chamado ("Sugeridos pela IA"). **Só sugere:** quem cria é
a pessoa, pela revisão de sempre.

### Como funciona
- `triagem.ts`: o prompt (versão `TRIAGEM_PROMPT_VERSION`), os gatilhos e o
  **trecho**. A IA lê só o trecho (~500 caracteres do e-mail, sem a citação da
  mensagem anterior), que é o mesmo que fica guardado para o aprendizado.
- `triagemPiloto.ts`: a conferência. Lê as conversas novas desde a última vez
  (cursor por conta), tria no máximo 10 por vez (o resto fica para a próxima) e
  guarda a sugestão quando a IA diz "sim" com confiança ≥ 0,7.
- **Gatilhos (bandeja + aviso, desde 10/11/2026):** na **chegada**, o e-mail que parece
  pedido vai para a bandeja do app, em silêncio (cobre o pedido que ninguém respondeu).
  Quando a pessoa **responde**, a sugestão vira `respondeu: true` e o app mostra o aviso
  (janela igual à de ligação encerrada). Se a chegada não tinha sugerido, a resposta é
  triada com o texto dela e a sugestão já nasce respondida. Na Fase 0, 38 de 41 chamados
  reais tinham resposta, contra 18 das 609 sugestões sem chamado do Alberto.
- **Confiança mínima por pessoa:** a sugestão é guardada a partir de 0,7, mas a pessoa
  vê (e é avisada) só de 0,85 para cima; o resto fica atrás do "Mostrar todas". Pela
  revisão humana da Fase 0, de 0,85 para cima 12 eram chamado e nenhuma era alarme falso;
  entre 0,70 e 0,85, 3 eram chamado e 8 não eram. 5 "não é chamado" seguidos sobem o limiar
  da pessoa para 0,9; abrir chamado de uma sugestão volta para 0,85. "Não é para mim" e "Já
  virou chamado" não contam.
- **Conversa encerrada** (qualquer desfecho menos "ignorada") não volta a ser sugerida
  por 30 dias, nem com resposta nova. Chamado criado de uma conversa que **não** estava
  na bandeja também a encerra (desde 13/11/2026), sem virar rótulo: antes, a conferência
  seguinte sugeria algo já feito (chamado aberto antes do relógio de 20 min, ou antes de
  a pessoa entrar no piloto).
- **Busca:** fora só as abas Promoções e Social. A aba Fóruns entra, porque 5 dos 36
  chamados do Gabriel na Fase 0 vieram de lá (e-mail mandado para grupo).
- **Desfechos** (o rótulo do aprendizado): "virou chamado" é anotado quando o chamado
  de e-mail é criado de uma conversa sugerida (`gmail.controller`); "ignorada" quando a
  sugestão passa 7 dias sem ação; os botões do "Não é chamado" gravam o desfecho do
  motivo (`MOTIVOS_NAO_E_CHAMADO`). **Só `nao_e_chamado` é exemplo negativo.** "Não é
  para mim" (`nao_e_para_mim`, caixa compartilhada: pode ser chamado de outra pessoa) e
  "Já virou chamado" (`ja_era_chamado`) ficam de fora do negativo no treino.
- A lista de motivos vai na resposta da conferência: motivo novo não precisa de
  versão nova do app.

### Quem participa
Só as contas da tabela `triagem_piloto` (Supabase). Fora dela a rota responde
`{ ativo: false }` sem ler a caixa nem gastar IA, e o app esconde a seção (e só
pergunta de novo a cada 6 h, ou ao abrir). Entrar e sair valem na próxima
pergunta do app. Para mudar, sem deploy:

```bash
ENV_FILE=../.env npx tsx scripts/triagem-piloto.ts listar
ENV_FILE=../.env npx tsx scripts/triagem-piloto.ts entrar fulano@contas.com.br
ENV_FILE=../.env npx tsx scripts/triagem-piloto.ts sair fulano@contas.com.br
```

### Endpoints
- `POST /api/gmail/triagem/conferir` `{ profileToken, setor?, apenasListar? }`:
  `apenasListar` só devolve as sugestões já achadas (abrir a aba); sem ele, lê a caixa.
- `POST /api/gmail/triagem/desfecho` `{ profileToken, threadId, motivo }`, com
  motivo `nao_e_para_mim | aviso_automatico | ja_virou_chamado | nao_e_pedido | outro`.

As duas aceitam só o `profileToken`, como a foto: a resposta tem assunto e
remetente da caixa de alguém.

### Dados e custo
- **Onde mora: no Supabase** (Postgres, plano gratuito), desde 12/11/2026. Até ali era
  o Redis, e o Upstash gratuito (~500 mil comandos por mês) não aguentaria todo mundo
  no piloto: eram ~8 mil comandos por pessoa por mês. No Supabase o limite é de espaço
  (500 MB) e tráfego (5 GB/mês), não de comando. Tabelas em `supabase/triagem.sql`
  (rodar no SQL Editor); acesso só pelo backend, com `SUPABASE_URL` e
  `SUPABASE_SECRET_KEY` (`triagemBanco.ts`, chamadas REST diretas). O RLS fica ligado e
  sem política: a chave publicável não lê nada.
- `triagem_registro` recebe cada triagem (assunto, domínio do remetente, **trecho**,
  decisão, confiança, motivo, versão do prompt) e cada desfecho, como texto JSON. A
  `copia-analise` leva para a tabela `triagem` do DuckDB a cada 2 h e **apaga do
  Supabase o que já copiou** (fica só o registro mais novo, de marcador). O backend
  só grava nela, nunca lê. Guardar o trecho por tempo indeterminado foi decisão do
  dono (09 e 10/11/2026); quem guarda é o DuckDB.
- Tabelas auxiliares: `triagem_sugestao` (sugestões pendentes), `triagem_conta`
  (`janela_ms` + `vistas`: onde a próxima busca começa e as conversas já vistas da
  janela, quando havia mais de 10; e `dispensas`, o limiar da pessoa),
  `triagem_feito` (30 dias, para não pagar IA duas vezes: o insert que não entra é o
  que impede duas conferências juntas, app aberto em 2 PCs, de pagar a IA duas vezes)
  e `triagem_encerrada` (30 dias). Os vencidos saem na primeira conferência do dia de
  cada instância.
- **Redis numa conferência:** zero, com o token do Gmail (55 s) e o robozinho (6 h) na
  memória da função; o teste "conferencia sem nada novo" fixa isso. Sem eles, 1 de
  cada. O `profileToken` → conta continua no Redis (12 h na memória).
- **Troca de 12/11/2026:** `scripts/triagem-para-supabase.ts` levou o estado (piloto,
  cursores, dispensas, bandejas, "feito", encerradas e o que restava da
  `triagem:list`). Rodar com `--simular` antes. As chaves `triagem:*` antigas do Redis
  ficaram (o `triagem:modelo` continua em uso).
- **Custo:** ~1.530 tokens de entrada e ~70 de saída por triagem, US$ 0,0002 (Fase 0).
  Vai para a tabela `triagem_uso` (um registro por conferência) e o `/admin` soma com o
  `uso:*` do Redis (`usage.ts`): fonte **"Triagem de e-mail"**, **sem ramal** (com
  ramal, entraria no "IA sem chamado"). Se o Supabase falhar, o painel sai sem a
  triagem e o motivo vai para o `/admin/erros`.

### Fase 0 (medição no histórico)
`scripts/triagem-fase0.ts` roda a triagem nas caixas desde uma data e compara com os
chamados de e-mail reais do feedback. Grava resultado + trecho em
`Desktop\Database\data\fase0\` (fora do git) e o gasto no painel com o ramal 258.
**Cuidado com o limite do Gmail:** 6.000 unidades de consulta por minuto **por
pessoa**, o mesmo que o app usa. De dia, rode com `--intervalo 3000`. `--teto-usd`
para a rodada ao chegar no valor.

### Robozinho: filtro com auditoria (desde 11/11/2026)
Um modelo pequeno (`triagemModelo.ts`: regressão logística sobre TF-IDF de palavras
genéricas) imita a decisão da IA e dá a nota de cada e-mail **antes** de chamá-la.
- Nota abaixo do corte (0,02): o e-mail é descartado sem IA (`filtrado: true` no
  `triagem_registro`). **1 em cada 10 desses vai para a IA mesmo assim** (`auditoria: true`):
  é o que mede o erro do robozinho em produção. Taxa em `TRIAGEM_AUDITORIA` (padrão 0,1).
- Todo registro leva `notaModelo` e `versaoModelo`.
- **O modelo mora no Redis (`triagem:modelo`), não no código:** este repositório é
  público e o vocabulário, mesmo genérico, tem sobrenomes. Sem modelo, nada é filtrado.
  Não foi para o Supabase com o resto: são 176 KB, e baixado a cada conferência
  gastaria o tráfego gratuito de lá. Fica 6 h na memória da função (trocar o modelo
  vale em até 6 h).
  `scripts/triagem-modelo.ts ver | subir <modelo.json> | tirar` (tirar = desligar já).
- Treino em Python (scikit-learn): `ml/exportar.py` do repositório privado `copia-analise` (Desktop/Database), com os e-mails da Fase 0 fora do git. A conta do
  backend é a mesma do Python: o teste sintético (`triagemModelo.test.ts`) confere até
  1e-9, e nos 11.003 e-mails reais a maior diferença foi 5,6e-16.
- Medido na Fase 0 (prova = 3 caixas do DP que o modelo não viu): descartou ~40% sem
  perder nenhuma sugestão visível (0 de 919) nem chamado real (0 de 32); suporte, ~62%.
