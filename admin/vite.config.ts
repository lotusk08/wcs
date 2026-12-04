import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js';

// After the bundle is written: its hash, for the admin page's script URL (`/admin.js?v=<hash>`). The Worker reads
// admin.json; Cloudflare serves admin.js itself as a static file (public/_headers sets its caching).
const bundleHash = () => ({
  name: 'line-bundle-hash',
  apply: 'build' as const,
  enforce: 'post' as const,
  writeBundle(options: { dir?: string }) {
    const dir = options.dir ?? path.resolve(import.meta.dirname, 'dist');
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'admin.js'))).digest('hex').slice(0, 12);

    fs.writeFileSync(path.join(dir, 'admin.json'), `${JSON.stringify({ hash })}\n`);
  },
});

export default defineConfig({
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
  },

  plugins: [react(), cssInjectedByJsPlugin(), bundleHash()],

  build: {
    target: 'es2020',
    minify: true,
    lib: {
      entry: path.resolve(import.meta.dirname, 'src/index.jsx'),
      fileName: () => 'admin.js',
      formats: ['es'],
    },
    rolldownOptions: {
      output: { minify: true },
    },
  },

  server: {
    port: 9010,
  },
});
