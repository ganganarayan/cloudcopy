import { defineConfig } from 'tsup';

export default defineConfig({
  // The transfer worker is its own file: worker threads load it by path (see engine/pipe.ts).
  entry: { index: 'src/index.ts', 'pipe.worker': 'src/engine/pipe.worker.ts' },
  format: 'esm',
  target: 'node20',
  outDir: 'dist',
  sourcemap: true,
  clean: true,
  // Bundle workspace packages (they ship TS sources, not dist)
  noExternal: [/^@cloudcopy\//],
});
