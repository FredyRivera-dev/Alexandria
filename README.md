# alexandria

The source code lives in `src/`, with `src/index.ts` as the entry point.

## Setup

```bash
bun install
```

## Scripts

```bash
bun dev          # Run src/index.ts in watch mode
bun start        # Run src/index.ts
bun run typecheck # Type-check with bun check
bun run build    # Bundle src/index.ts to dist/
```

You can import from `src/` using the `@/` alias:

```ts
import { something } from "@/server/something";
```

Run `bun lint` to find problems in the code and `bun fmt` to format it.

This project was created using `bun init` in bun v1.5.0. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
