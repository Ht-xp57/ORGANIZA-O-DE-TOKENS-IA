# AI Cost Tracker

Painel local para rastrear gastos com APIs de IA (OpenAI, NVIDIA NIM, etc.). Roda 100% no seu computador.

## Requisitos
- Node.js 20+

## Instalação
```bash
git clone <repo>
cd ai-cost-tracker
npm install
```

## Uso
```bash
npm start
# abre http://127.0.0.1:3000 no navegador
```

## Funcionalidades
- **Proxy OpenAI-compatível**: Configure seus clientes para `http://127.0.0.1:3000/v1`
- **Dashboard**: Totais (US$/R$), filtros de tempo, tabelas por provedor/modelo/chave, gráfico diário
- **Preços editáveis**: US$ por 1M tokens (entrada/saída). Se não tem preço, mostra só tokens.
- **Chaves**: Adicione NVIDIA NIM (base URL fixa) ou qualquer provedor OpenAI-compatível. Teste, ative/desative, defina default.
- **Comando**: Caixa de texto executa `import`, `test-key <alias>`, `recalc`, `help`
- **Importa OpenCode**: `import` lê `%APPDATA%\opencode\opencode.db` (somente leitura, sem duplicar)

## Configurar OpenCode
1. **Backup**: 
   - Windows: `copy %APPDATA%\opencode\opencode.json %APPDATA%\opencode\opencode.json.backup`
   - Linux/Mac: `cp ~/.config/opencode/opencode.json ~/.config/opencode/opencode.json.backup`
2. Edite `opencode.json`:
```json
{
  "api": {
    "baseURL": "http://127.0.0.1:3000/v1",
    "key": "seu-alias-aqui"
  }
}
```
3. Reinicie o OpenCode. As chamadas passarão pelo tracker.

## Segurança
- Servidor só escuta `127.0.0.1:3000`
- Chaves salvas em `data/keys.json` (gitignored)
- Nunca loga chaves completas

## Desenvolvimento
```bash
npm test        # roda testes com mocks (não gasta chaves)
```

## Estrutura
```
ai-cost-tracker/
├── server.js           # Express + proxy + API
├── database.js         # SQLite + queries
├── data/
│   ├── tracker.sqlite  # Banco local
│   ├── keys.json       # Chaves (gitignored)
│   ├── pricing.json    # Preços editáveis
│   └── settings.json   # Cotação, etc.
├── public/
│   └── index.html      # Dashboard
├── test/               # Testes com mocks
└── README.md
```
