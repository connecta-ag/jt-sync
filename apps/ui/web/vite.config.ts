import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// `pnpm ui:build` writes dist/ui/web/; `pnpm ui:dev` proxies /api to the local UI server (apps/ui/dev.ts).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [tailwindcss()],
  oxc: { jsx: { runtime: 'automatic' } },
  build: {
    outDir: fileURLToPath(new URL('../../../dist/ui/web', import.meta.url)), emptyOutDir: true, assetsDir: 'assets',
    // lucide-react marks its modules "use client"; the directive is meaningless in a client-only bundle.
    rolldownOptions: { onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); } },
  },
  server: { proxy: { '/api': `http://127.0.0.1:${process.env.JT_SYNC_UI_API_PORT ?? '8787'}` } },
});
