# WhoDB

WhoDB is a lightweight SQL and NoSQL database explorer adapted as a native Nimi Desktop App. It pairs WhoDB's React workspace (table browser, ER schema graph, and SQL Scratchpad) with an embedded pure-Go backend, a ready-to-explore local SQLite sample database, and an on-demand Nimi AI SQL & Schema Copilot.

## What You Can Do

- **Explore tables and rows immediately**: First launch automatically opens a persistent local SQLite e-commerce sample database (`users`, `products`, `orders`, `order_items`, `payments`, and `order_summary`) stored inside your Nimi profile with no login wall.
- **Inspect schemas and relationships**: Switch to **Graph** to visualize foreign-key relationships across tables, or open **Scratchpad** to write and run SQL with schema-aware autocompletion and query history.
- **Connect to your own databases**: Use the sidebar profile menu or **Disconnect** to connect to any local SQLite database file or PostgreSQL, MySQL, MariaDB, MongoDB, Redis, ClickHouse, Elasticsearch, or Memcached server.
- **Ask questions in plain language with AI SQL & Schema Copilot**: Open **Chat** from the sidebar or click **AI SQL Copilot** inside **Scratchpad** to convert natural-language questions into schema-aware SQL drafts staged in **Scratchpad** for explicit user review before execution, explain query plans, and generate index optimization recommendations using your Nimi-configured model—without pasting external OpenAI or Anthropic API keys.

## First Steps

1. Launch **WhoDB** from Nimi Home. Your persistent local sample SQLite workspace (`Sample SQLite Database`) opens directly into the live tables view.
2. Click any table (`users`, `products`, `orders`, `order_items`, `payments`) to inspect and edit rows, open **Graph** to inspect foreign-key relationships, or open **Scratchpad** to run custom SQL queries.
3. Click **Chat** in the sidebar or **AI SQL Copilot** in **Scratchpad** whenever you want AI assistance. On first use, Nimi will guide you on demand to connect or pick a model for the **AI SQL & Schema Copilot** (`sql_copilot`) slot.

## AI Model Slots

- **`sql_copilot` (`text.generate`, required for AI features)**: Converts natural-language questions into dialect-appropriate, schema-aware SQL queries, explains SQL queries and execution plans, and suggests indexes for the currently connected database. All table browsing, ER graphs, and manual SQL execution work offline without configuring an AI model.

## Data Storage & Privacy

- The local sample SQLite database (`whodb-data/whodb-sample.db`) and WhoDB workspace state live privately inside your Nimi-managed Electron `userData` directory.
- The embedded pure-Go WhoDB service binds exclusively to an ephemeral loopback port (`127.0.0.1`) authenticated by a per-launch 256-bit host key between Electron and the local backend.
- Upstream telemetry (PostHog), automatic update checks, and external onboarding scripts are disabled. Only schema metadata and prompts you explicitly submit to the AI SQL & Schema Copilot are sent to the model you select in Nimi.

## Limitations

- DuckDB and upstream BAML CFFI chat endpoints are excluded in the pure-Go (`CGO_ENABLED=0`) desktop build; AI SQL workflows are provided by Nimi Runtime through the `sql_copilot` slot.
- All AI-generated SQL statements are staged into Scratchpad for explicit human review only and are never executed automatically; mutating statements (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`) are additionally flagged with a destructive warning badge.

## Help & Source

- Project repository: https://github.com/nimiplatform/whodb
- Issue tracker: https://github.com/nimiplatform/whodb/issues
- Upstream project: https://github.com/clidey/whodb
