# Tegra — Multi-DEX Trading Terminal

[![CI](https://github.com/AndrejaSRB/defi-terminal/actions/workflows/ci.yml/badge.svg)](https://github.com/AndrejaSRB/defi-terminal/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-61DAFB?logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)
![Bun](https://img.shields.io/badge/Bun-000000?logo=bun&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white)

How I design real-time frontends that connect to multiple trading backends: streaming WebSocket data, recovery after dropped connections, and pluggable adapters so a new backend plugs in without touching the UI.

**[Live demo →](https://defi-terminal-seven.vercel.app/)** · [Architecture](docs/architecture.md) · [WebSocket design](docs/websocket.md) · [Tests](#testing)

Under the hood it's a multi-DEX trading terminal, currently integrated with **HyperLiquid** and **Extended (StarkNet)**.

## Architecture

Hexagonal (Ports & Adapters): the UI only talks to one `DexNormalizer` interface, and each exchange is an adapter behind it. Data flows one way, from transport up to render.

```mermaid
flowchart TB
    subgraph Backends["Trading backends"]
        HLAPI["HyperLiquid<br/>WS + REST"]
        EXTAPI["Extended (StarkNet)<br/>WS + REST"]
    end

    subgraph Services["services/ — transport, framework-agnostic"]
        WSProxy["tradingWs proxy<br/>(one client interface)"]
        Single["TradingWebSocket<br/>one multiplexed socket"]
        Multi["MultiStreamWebSocket<br/>one socket per channel"]
        Lifecycle["heartbeat · backoff + jitter<br/>online/offline · tab visibility<br/>send queue · last-message cache"]
    end

    subgraph Normalizer["normalizer/ — adapters behind one port"]
        Port{{"DexNormalizer port<br/>+ ProtocolHooks"}}
        HL["HyperLiquid adapter"]
        EXT["Extended adapter"]
        Acc["OrderBookAccumulator<br/>snapshot + delta merge"]
    end

    subgraph App["React app"]
        Hooks["hooks/ — subscribe,<br/>reconcile via REST on reconnect"]
        Atoms["atoms/ — Jotai raw state"]
        UI["components/ — render only"]
    end

    HLAPI <--> Single
    EXTAPI <--> Multi
    Single --- WSProxy
    Multi --- WSProxy
    Lifecycle -.- Single
    Lifecycle -.- Multi

    HL --> Port
    EXT --> Port
    EXT --> Acc
    Port -. "wire format hooks" .-> WSProxy

    WSProxy -- "messages" --> Hooks
    Port -- "parse / format / REST snapshots" --> Hooks
    Hooks -- "onReconnect → REST refetch" --> HLAPI
    Hooks --> Atoms --> UI
```

The WebSocket clients know nothing about any exchange. Each adapter supplies `ProtocolHooks` (subscribe format, message parsing, ping/pong), so adding a backend means writing one adapter. See [Adding a New DEX](docs/adding-a-dex.md).

```
src/
  services/        → Transport (WebSocket, REST, framework-agnostic)
  normalizer/      → DEX adapters (parsing, formatting, protocol hooks)
  atoms/           → Raw state (Jotai, derived selectors)
  hooks/           → Orchestration (bind services to state)
  providers/       → Global data lifecycle
  components/      → Presentation only
```

## Bridging & Deposits

| DEX         | Provider                      | Strategy                                                 |
| ----------- | ----------------------------- | -------------------------------------------------------- |
| HyperLiquid | [LI.FI](https://li.fi/)       | Direct routing to HL L1, native Arbitrum bridge for USDC |
| Extended    | [Rhino.fi](https://rhino.fi/) | StarkNet bridge deposits                                 |

## Stack

| Concern    | Choice                                    |
| ---------- | ----------------------------------------- |
| Runtime    | Bun                                       |
| Build      | Vite                                      |
| UI         | React + TypeScript + Tailwind + shadcn/ui |
| State      | Jotai                                     |
| Routing    | TanStack Router                           |
| Wallet     | Privy                                     |
| Formatting | Biome                                     |
| Linting    | oxlint                                    |

## Getting Started

```bash
bun install
bun run dev
```

## Commands

| Command          | Description                       |
| ---------------- | --------------------------------- |
| `bun run dev`    | Start dev server                  |
| `bun run build`  | Typecheck + production build      |
| `bun run format` | Format with Biome                 |
| `bun run lint`   | Lint with oxlint                  |
| `bun run test`   | Run the test suite (Vitest)       |
| `bun run check`  | Format + lint + typecheck + tests |

## Testing

WebSockets have no delivery guarantees, so the parts most likely to break quietly are the ones that recover from a dropped connection. Those are what the tests cover, running against a fake WebSocket and fake timers (no network):

- [`single-connection.test.ts`](src/services/websocket/single-connection.test.ts): **reconnect reconciliation.** `onReconnect` (REST refetch) fires exactly once per reconnect, never on the first connect, a manual disconnect or a normal close. All channels are resubscribed *before* reconciliation starts. Covers recovery after dropped sockets, missed pongs, offline → online, and long-hidden tabs. Also checks exponential backoff, the 30s cap, giving up after 10 attempts, and the send queue flushing after a reconnect.
- [`orderbook-accumulator.test.ts`](src/normalizer/orderbook-accumulator.test.ts): **snapshot + delta merge.** Deltas that arrive before the REST snapshot are buffered and replayed in order on top of it, never twice. Zero-size levels are removed, and the book is sorted correctly.

```bash
bun run test
```

## Documentation

- [Architecture](docs/architecture.md) - layers, data flow, state management
- [WebSocket Design](docs/websocket.md) - protocol-agnostic client, reconnect reconciliation
- [Adding a New DEX](docs/adding-a-dex.md) - step-by-step integration guide
- [HyperLiquid](docs/dex/hyperliquid.md) - signing, universe ordering, deposits
- [Extended](docs/dex/extended.md) - StarkNet signing, order book accumulator

## Contributing

Contributions are welcome! To get started:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Install dependencies (`bun install`)
4. Make your changes
5. Run checks (`bun run check`)
6. Submit a pull request

## License

This project is licensed under the [MIT License](LICENSE).
