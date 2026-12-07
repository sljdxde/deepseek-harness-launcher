import { readFile } from 'node:fs/promises';

export const name = 'dsh-ui-enhanced';

const stylesheet = new URL('../client/host.css', import.meta.url);

export function apply(ctx, readStylesheet = () => readFile(stylesheet, 'utf8')) {
  ctx.inject(['webServer'], host => {
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-ui-enhanced/stylesheet',
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }

        let css;
        try {
          css = await readStylesheet();
        } catch (error) {
          console.warn('[dsh-ui-enhanced] Cannot read stylesheet:', error.code ?? error.name);
          res.writeHead(500, { 'cache-control': 'no-store' });
          res.end();
          return;
        }

        res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/css; charset=utf-8' });
        res.end(css);
      },
    }), 'dsh-ui-enhanced: stylesheet');
  });
}
