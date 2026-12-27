# Agent instructions

Playwright Reports Server is a self-hosted application for storing and viewing Playwright reports, merging sharded runs, and analyzing test results. The repository is a pnpm workspace containing apps in `apps/` and packages in `packages/`.

## Development

- Use Node.js 24+ and the repository's pinned pnpm version (`pnpm@11.17.0`).
- Install dependencies with `pnpm install`.
- Start the full development environment with `pnpm run dev`.
- Build with `pnpm run build`.
- Run tests with `pnpm test`; use `pnpm run test:backend`, `pnpm run test:frontend`, `pnpm run test:api`, or `pnpm run test:e2e` for narrower coverage.
- Check code with `pnpm run lint`, `pnpm run format:check`, and `pnpm run typecheck`.

## Change guidance

- Keep changes focused and follow the conventions of the app or package being changed.
- Add or update tests for behavior changes, and run the relevant checks above.
- Check for `AGENTS.md` files in the affected subdirectories and follow their additional instructions.
- Keep detailed product and deployment documentation in the existing README and docs site; avoid duplicating it here.
