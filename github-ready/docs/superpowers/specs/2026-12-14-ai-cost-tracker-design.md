# AI Cost Tracker - Design Document

## Intent & Why
Painel local (roda só no meu computador) para ver gastos com IAs cadastradas. Funciona como proxy compatível com API OpenAI: OpenCode e outros mandam chamadas para ele, ele repassa para a IA e anota consumo. Importa histórico do `opencode.db` (somente leitura). Mostra totais, filtros, divisão por provedor/modelo/chave, gráfico diário (barras tokens + linha custo), tabela de preços editável, caixa de comando.

## Goals
- Um comando sobe tudo (`node server.js`) → abre `http://127.0.0.1:3000`
- Proxy `/v1/chat/completions` compatível OpenAI
- Registra: timestamp, provider, model, key alias, input/output tokens, erro
- Importa `opencode.db` sem duplicar
- Totais em US$ e R$ (cotação editável), tokens, chamadas
- Filtros: hoje, 7d, 30d, tudo
- Tabelas: por provider, modelo, chave
- Gráfico diário: barras (tokens) + linha (custo US$) eixo Y secundário
- Tabela de preços por 1M tokens editável (sem inventar preços)
- Caixa de comando no topo (executa ações via `POST /api/command`)
- Chaves NVIDIA NIM (base URL fixa) + "Adicionar outra IA" (nome, base URL, chave)
- Teste de chave (chat minúsculo)
- Segurança: chaves só no computador, fora do Git, servidor só 127.0.0.1

## Non-Goals
- Autenticação/usuários múltiplos
- Deploy em nuvem
- Criptografia de chaves (arquivo local, fora do Git basta)
- Dashboard multi-tenant

## Constraints
- Node.js + Express + better-sqlite3 + HTML/JS vanilla (Chart.js CDN)
- Zero build step
- `data/` no `.gitignore`
- Mock responses para testes (não gastar chaves reais)

## Approaches Considered
| Approach | Trade-off | Picked? |
|----------|-----------|---------|
| Node + Express + vanilla HTML/JS | Simples, um comando, zero build | **Sim** |
| Node + TypeScript + Vite + React | Type safety, mais arquivos, build step | Não |
| Python + FastAPI | Também simples, mas pedido citou Node.js | Não |

## Architecture
```
ai-cost-tracker/
├── package.json
├── server.js           # Express + proxy + SQLite + API routes
├── database.js         # SQLite schema, queries, opencode import
├── data/
│   ├── tracker.sqlite  # Banco local (gitignored)
│   ├── keys.json       # Chaves salvas (gitignored)
│   ├── pricing.json    # Preços editáveis
│   └── settings.json   # Cotação, etc.
├── public/
│   └── index.html      # Dashboard único
└── README.md
```

## Database Schema
```sql
-- calls: cada chamada registrada
CREATE TABLE calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,           -- unix ms
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  key_alias TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  cost_usd REAL,                 -- null se preço desconhecido
  error TEXT,                    -- null se ok
  raw_request TEXT,              -- JSON stringificado (truncado)
  raw_response TEXT              -- JSON stringificado (truncado)
);

-- api_keys: chaves cadastradas
CREATE TABLE api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alias TEXT UNIQUE NOT NULL,
  provider TEXT NOT NULL,        -- 'nvidia' | 'custom'
  base_url TEXT NOT NULL,
  key_hash TEXT NOT NULL,        -- últimos 4 chars para exibição
  key_encrypted TEXT NOT NULL,   -- chave completa (arquivo local)
  is_active INTEGER DEFAULT 1,
  is_default INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- pricing: preços por 1M tokens (USD)
CREATE TABLE pricing (
  provider_model TEXT PRIMARY KEY,  -- 'openai/gpt-4o', 'nvidia/nemotron-3-ultra'
  input_usd_per_1m REAL,
  output_usd_per_1m REAL,
  updated_at INTEGER
);

-- settings: cotação, etc.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

## Proxy Flow
1. Cliente manda `POST /v1/chat/completions` com `Authorization: Bearer <alias>`
2. Servidor resolve alias → chave ativa (`is_default=1` ou primeiro ativo)
3. Repassa para `base_url` da chave com header `Authorization: Bearer <chave_real>`
4. Lê resposta:
   - Non-streaming: `response.usage` direto
   - Streaming: acumula `data: {...usage...}` lines
5. Calcula custo se houver preço em `pricing`
6. `INSERT` em `calls`
7. Devolve resposta original ao cliente

## Import opencode.db
- Local padrão Windows: `%APPDATA%\opencode\opencode.db`
- `SELECT * FROM usage` (ou tabela equivalente)
- `INSERT OR IGNORE INTO calls (...)` com hash único (ts+provider+model+tokens) para evitar duplicatas

## Frontend (public/index.html)
- Topo: cards totais (US$, R$, tokens, chamadas) + cotação editável + input comando
- Filtros: botões Hoje / 7d / 30d / Tudo
- Abas/Tabelas: Por Provedor | Por Modelo | Por Chave
- Gráfico: Chart.js, barras (tokens) + linha (custo US$) eixo Y direito
- Modal Preços: tabela editável (provider/model, input, output), salva em `pricing.json` + DB
- Modal Chaves: lista (alias, provider, últimos 4, ativa, default), botões Adicionar NVIDIA / Adicionar Outra / Testar / Ativar / Desativar / Apagar
- Comando: `POST /api/command` → executa `import`, `test-key <alias>`, `recalc`, `help` → mostra output abaixo do input

## Security
- `app.listen(3000, '127.0.0.1')`
- `data/` no `.gitignore`
- Chaves nunca no console/logs
- Proxy remove header `Authorization` antes de logar request

## Testing with Mocks
- `npm test` roda servidor em porta aleatória, manda requests fake com `nock`/`msw` simulando respostas OpenAI/NVIDIA com `usage` conhecido
- Verifica: gravação no DB, cálculo de custo, resposta proxy idêntica

## OpenCode Integration
- Backup `opencode.json` → `opencode.json.backup`
- Altera `api.baseURL` para `http://127.0.0.1:3000/v1`
- Adiciona `api.key` = alias da chave default
- Mostra diff antes de aplicar