# Contributing to Stellar Tags

Thanks for your interest in improving Stellar Tags! This guide walks you through the development workflow, conventions, and review process so you can get productive quickly.

> **Security:** Please do not report security vulnerabilities through public issues or pull requests. See [SECURITY.md](SECURITY.md) for our responsible disclosure process.

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| [Git](https://git-scm.com/) | any recent | everything |
| [Node.js](https://nodejs.org/) and npm | 22.13 or later (CI uses 22) | frontend, backend, scripts |
| [Docker](https://docs.docker.com/get-docker/) | Compose v2 (`docker compose`) | local Postgres, Redis and Stellar network |
| [Rust](https://rustup.rs/) and Cargo | latest stable, with the `wasm32-unknown-unknown` target | smart contract |
| [stellar CLI](https://github.com/stellar/stellar-cli) | 27.1.0 (the version CI pins) | generating contract bindings, deploying |

You only need Rust and the stellar CLI if you work on the contract:

```bash
rustup toolchain install stable
rustup target add wasm32-unknown-unknown
cargo install --locked stellar-cli --version 27.1.0
```

## Repository Layout

- `payment-dashboard/` - React + Vite frontend.
- `stellar-payment-platform/` - Node.js API server, using PostgreSQL through Prisma.
- `payment_router/` - Rust/Soroban smart contract.

Each part has its own dependencies, so install and run only what you need.

## Local Setup

1. Fork the repository and clone your fork:
   ```bash
   git clone https://github.com/<your-username>/SoroTags.git
   cd SoroTags
   ```
2. Start PostgreSQL and Redis:
   ```bash
   docker compose --profile dev up -d postgres redis
   ```
   Every Compose service belongs to a profile (`dev`, `full`, `test` or
   `integration`), so a plain `docker compose up` starts nothing. See the
   [Docker Compose profiles](README.md#docker-compose-profiles) table in the
   README for what each one runs.
3. Set up and start the backend on `http://localhost:5000`:
   ```bash
   cd stellar-payment-platform
   npm install
   cp .env.example .env
   npm run prisma:deploy
   npm run db:seed
   npm run dev
   ```
   The `DATABASE_URL` in `.env.example` already matches the `dev` database.
4. In another terminal, start the frontend:
   ```bash
   cd payment-dashboard
   npm install --legacy-peer-deps
   npm run dev
   ```
   `payment-dashboard/.env` already points `VITE_API_BASE` at the local backend.
5. Build the contract, if you are working on it:
   ```bash
   cd payment_router
   cargo build --target wasm32-unknown-unknown --release
   ```

All supported settings are listed under
[Environment variables](README.md#environment-variables) in the README. Never
commit real credentials.

## Branching Strategy

- Branch off `main` for all work.
- Use a descriptive, prefixed branch name:
  - `feat/<short-description>` for new features
  - `fix/<short-description>` for bug fixes
  - `docs/<short-description>` for documentation
  - `chore/<short-description>` for maintenance
- Keep branches focused on a single issue or change.

## Commit Message Format

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <short summary>
```

Common types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`. For example:

```
fix(backend): reject non-hex hash memos
```

## Code Style

- **Frontend (React):** run ESLint and the type check:
  ```bash
  cd payment-dashboard
  npm run lint
  npm run typecheck
  ```
- **Contract (Rust):** format and lint with Clippy:
  ```bash
  cd payment_router
  cargo fmt
  cargo clippy --all-targets --all-features -- -D warnings
  ```
- Match the existing structure, naming, and patterns in the codebase.

## Pre-commit Hook

This repository uses [Husky](https://typicode.github.io/husky/) to run checks before each commit (see `.husky/pre-commit`). The hook runs:

1. **Lint** — `npx lint-staged`, on the staged files.
2. **Unit tests** — `npm run test:unit`, which runs Jest against `tests/unit` only (`--testPathPattern=tests/unit --passWithNoTests`).

The hook is intentionally limited to a fast subset of tests so it completes in under 30 seconds on a modern developer machine. Integration and e2e tests, as well as Rust tests, are **not** run in the hook — they are covered by CI. A failing unit test will block the commit; fix the failure (or, if you must, bypass with `git commit --no-verify`, though CI will still enforce the checks).

## Tests

All changes should include or update tests where appropriate. Run the suite for every part you touched before opening a PR. Each command starts from the repository root.

### Frontend

```bash
cd payment-dashboard
npm test
```

### Backend

```bash
cd stellar-payment-platform
npm test
```

Run a single file with `npx jest tests/validateMemo.test.js`. CI runs `npm run test:coverage`, which also fails when coverage drops below the thresholds in `package.json`.

### Smart contract

```bash
cd payment_router
cargo test --features testutils
```

This can update the files in `payment_router/test_snapshots/`; commit those changes, because CI fails when they are out of date.

If you changed the contract's public interface, also run `npm run generate:bindings` from the repository root and commit the updated `packages/types`.

### Integration and end-to-end

These need a running Docker stack. See [tests/integration/README.md](tests/integration/README.md) for the contract tests against a local Stellar network, and [stellar-payment-platform/tests/e2e/README.md](stellar-payment-platform/tests/e2e/README.md) for the API end-to-end tests.

## Pull Requests

1. Push your branch to your fork and open a PR against `main`.
2. Fill out the PR template (`.github/pull_request_template.md`) completely.
3. Link the issue your PR addresses (e.g. `Closes #123`).
4. Ensure CI passes and all tests are green.
5. Respond to review feedback promptly. A maintainer will review and merge once approved.

## Security Practices

This project implements the following security measures:

### Input Validation

- **Body schemas** use Zod with `.strip()` to remove unknown fields before passing data to handlers. This prevents mass-assignment attacks where attackers inject extra fields (e.g., `isAdmin: true`) into request bodies.
- All user input is validated and sanitized before database operations.

### CSV Export

- Exported CSV files follow RFC 4180 standard:
  - All fields are wrapped in double quotes
  - Internal quotes are escaped by doubling (`""`)
  - This ensures fields containing commas, newlines, or quotes don't corrupt the output

### Secret Scanning

- CI runs TruffleHog on every push and PR using the `secret-scan.yml` workflow.
- The scanner is configured with `--fail` to block merges when secrets are detected.
- Known test secrets can be added to `.github/trufflehog-ignore.txt` (must be invalidated/placeholder values).

## Questions?

If anything here is unclear, open an issue or start a discussion — we're happy to help.
