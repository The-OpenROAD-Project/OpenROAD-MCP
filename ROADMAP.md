# OpenROAD MCP Roadmap

## Current release

The project maintains the TypeScript server on npm (`npx openroad-mcp`).
See the [changelog](CHANGELOG.md) for release notes and [GitHub releases](https://github.com/The-OpenROAD-Project/openroad-mcp/releases) for the latest release.
The project removed the Python distribution in v1.0.0.

### What ships today

- Interactive OpenROAD sessions with PTY support (`node-pty`)
- Session management — create, list, inspect, terminate
- Command history, session output search, and performance metrics
- ORFS tools to run individual stages or a full flow, check progress, cancel jobs, and read metrics
- Report image listing and base64 delivery (`.webp`, auto-compressed with sharp)
- Three-tier Tcl command whitelist (see [docs/SECURITY.md](docs/SECURITY.md))
- `stdio` and Streamable HTTP transports
- Docker image on GHCR (`ghcr.io/the-openroad-project/openroad-mcp:latest`)
- 30+ MCP client configurations documented

---

## Validation and API review

The [real-flow checklist](docs/TESTING.md) still lists the ORFS observations and AutoTuner comparison as pending.
The original v1.0 plan also called for freezing MCP tool signatures and reviewing the [API reference](docs/API.md).

---

## Post v1.0 ideas

These are tracked as issues and will be scheduled based on community priority:

- **Session persistence across restarts** (#57)
- **Design space exploration** — parameter sweeps and optimization loops
- **Real-time monitoring** — stream OpenROAD metrics during long runs
- **Checkpoint management** — save/restore design state
- **Authentication for the HTTP transport**
- **Per-command whitelist granularity** (#55)
- **Jupyter notebook support**

---

## Release highlights through v1.1.0

| version | changelog date | highlights |
|---------|----------------|------------|
| v0.1.0 | 2026-02-19 | PTY sessions, session management, report images, CLI, Gemini integration |
| v0.2.0 | 2026-03-18 | HTTP transport, whitelist/permissions, token efficiency benchmarks |
| v0.3.0 | 2026-03-25 | Production Dockerfile, GHCR publishing, restored test coverage |
| v0.4.0 | 2026-03-29 | MCP registry publishing, cross-platform CI, performance benchmarks |
| v0.5.3 | 2026-06-06 | Expanded client docs (14+ clients), cross-platform CI, dependency bumps |
| v0.5.4 | 2026-06-09 | Org migration to The-OpenROAD-Project, urllib3 CVE fix |
| v0.5.5 | 2026-06-09 | PyPI trusted publishing |
| v0.6.0 | 2026-07-25 | TypeScript server available on npm alongside the Python distribution |
| v0.6.1 | 2026-07-29 | Relative path for the npm executable and dependency fixes |
| v1.0.0 | 2026-08-11 | Switch to TypeScript only, a single Dockerfile, and TypeScript CI |
| v1.0.1 | 2026-08-22 | PTY command execution fix and updated demo assets |
| v1.1.0 | 2026-08-26 | Tools to run ORFS stages, manage jobs, and read metrics |

---

## How to contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for the Node/vitest workflow.

- **Bug reports and feature requests:** [GitHub Issues](https://github.com/The-OpenROAD-Project/openroad-mcp/issues)
- **Discussion:** [GitHub Discussions](https://github.com/The-OpenROAD-Project/openroad-mcp/discussions)
