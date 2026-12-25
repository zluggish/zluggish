import { resolve } from 'node:path';
import { defineConfig, normalizePath } from 'vite';

const root = import.meta.dirname;
const repository = normalizePath(resolve(root, '../..'));

export default defineConfig({
  plugins: [
    {
      name: 'serve-media',
      configureServer({ middlewares }) {
        middlewares.use((request, _response, next) => {
          if (request.url?.startsWith('/media/')) {
            request.url = `/@fs/${repository}${request.url}`;
          }

          next();
        });
      },
    },
  ],
  build: {
    outDir: 'build',
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        main: resolve(root, 'index.html'),
        notFound: resolve(root, '404.html'),
      },
    },
  },
});
