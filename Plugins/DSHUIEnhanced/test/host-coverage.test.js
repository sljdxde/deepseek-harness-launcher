import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { apply } from '../lib/index.js';
import { findDuplicateSelectors } from './helpers/css-parser.js';

async function withHost(verify, readStylesheet) {
  const routes = new Map();
  let dispose;
  apply({
    inject(services, callback) {
      assert.deepEqual(services, ['webServer']);
      callback({
        effect(setup) { dispose = setup(); },
        webServer: {
          register(route) {
            routes.set(route.path, route.handler);
            return () => routes.delete(route.path);
          },
        },
      });
    },
  }, readStylesheet);
  const server = createServer((req, res) => {
    const handler = routes.get(req.url);
    if (handler) {
      Promise.resolve(handler(req, res)).catch(error => res.destroy(error));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fetchStyles = options => fetch(`http://127.0.0.1:${server.address().port}/dsh-ui-enhanced/stylesheet`, options);
  try {
    await verify(fetchStyles, dispose);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('serves native-host CSS and withdraws the route on unload', async () => {
  await withHost(async (fetchStyles, dispose) => {
    const response = await fetchStyles();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/css/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const css = await response.text();
    assert.match(css, /body\[data-dsh-ui-background\]\s*\{[^{}]*background:\s*var\(--dsh-ui-art\)/);
    assert.match(css, /\.pI_x6G_frame/);
    assert.match(css, /\.pI_x6G_sidebarCol/);
    assert.match(css, /\.pI_x6G_rightbarCol/);
    assert.match(css, /\.hHd-Xa_root/);
    assert.match(css, /\.dsh-ui-brand-mark/);
    assert.match(css, /\.dsh-ui-rail-brand::after/);
    assert.match(css, /:is\(\.dsh-ui-rail-icon, \.dsh-ui-rail-brand \.dsh-ui-brand-mark\)\s*\{[^{}]*width:\s*var\(--dsh-ui-nav-icon-size, 19px\)[^{}]*height:\s*var\(--dsh-ui-nav-icon-size, 19px\)/);
    assert.match(css, /\.dsh-ui-registered-plugin-icon > \*\s*\{[^{}]*width:\s*100%[^{}]*height:\s*100%/);
    assert.match(css, /\.dsh-ui-registered-plugin-icon > \.dsh-archive-trigger-icon\s*\{[^{}]*width:\s*100%[^{}]*height:\s*100%/);
    assert.match(css, /\.dsh-ui-section-heading/);
    assert.match(css, /\[data-global-panel\] \.dsh-pm-page:not\(\.dsh-pm-notes-page\)\s*\{[^{}]*position:\s*absolute/);
    assert.match(css, /@container \(max-width: 360px\)/);
    assert.match(css, /\.hHd-Xa_panelList/);
    assert.match(css, /\.hHd-Xa_footArea/);
    assert.match(css, /html\[data-dsh-ui-enhanced="1"\][^{]*\.dsh-ui-rail/);
    assert.match(css, /html\[data-dsh-ui-enhanced="1"\] body\[data-dsh-ui-neutral="1"\]\s*\{\s*padding-left:\s*52px/);
    assert.match(css, /body:not\(\[data-ds-dark-theme\]\)\[data-dsh-ui-neutral="1"\]\s*\{[^{}]*--dsh-ui-canvas:\s*#f6f6f4/);
    assert.match(css, /\.hHd-Xa_brandIdentity/);
    assert.match(css, /\.bhn1Oq_sectionLabel/);
    assert.match(css, /\.YDXeBa_projectRow/);
    assert.match(css, /\.YDXeBa_sessionRow/);
    assert.match(css, /\.YDXeBa_projectRow\[data-row-key\^="workspace:"\]/);
    assert.match(css, /\.dsh-ui-sidebar-task-header\s*\{[^{}]*position:\s*relative/);
    assert.match(css, /\.dsh-ui-sidebar-task-header \.YDXeBa_chevron\s*\{[^{}]*position:\s*absolute[^{}]*inset-inline-end:\s*0[^{}]*translate:\s*var\(--dsh-ui-chevron-shift, 0px\) -50%/);
    assert.match(css, /\.dsh-ui-empty-tasks \.dsh-ui-sidebar-task-header > \.dsh-ui-task-chevron\s*\{[^{}]*position:\s*absolute[^{}]*inset-inline-end:\s*0/);
    assert.match(css, /\.dsh-ui-sidebar-task-header \.dsh-ui-task-create\s*\{[^{}]*inset-inline-end:\s*31px[^{}]*translate:\s*var\(--dsh-ui-chevron-shift, 0px\) -50%/);
    assert.match(css, /\[data-sidebar-right-panel="fullscreen"\]/);
    assert.match(css, /\[data-slot="main\.conversation"\] > \[data-phase\]/);
    assert.match(css, /\[data-conversation-content\]/);
    assert.match(css, /\[data-composer-card\]/);
    assert.match(css, /\[data-message-bubble\]/);
    assert.doesNotMatch(css, /\.prototype-|\.arc-page|\.launcher-shell/);
    assert.doesNotMatch(css, /#315dcc/);
    assert.doesNotMatch(css, /Sites|Spaces|Code Review/);
    assert.match(css, /PROTOTYPE_NEUTRAL_THEME_START/);
    assert.ok(/body\[data-dsh-ui-neutral="1"\][^{]*\.dsh-ui-rail\s*\{[^{}]*position:\s*fixed/.test(css));
    assert.ok(/\[data-dsh-ui-workspaces-folded\][^{]*workspace:[^{]*\{\s*display:\s*none/.test(css));
    assert.match(css, /\[data-dsh-ui-workspaces-folded\] > :not\(\.dsh-ui-empty-tasks, \.dsh-ui-task-notice\):not\(:has\(\[data-dsh-ui-sidebar-task-group\]\)\)/);
    assert.ok(/\.dsh-ui-attention > button,[\s\S]*?\[data-dsh-ui-sidebar-section="workspaces"\][\s\S]*?min-height:\s*40px/.test(css));
    assert.ok(/\.dsh-ui-side-section-count[\s\S]*?border-radius:\s*6px/.test(css));
    assert.ok(/body\[data-dsh-ui-neutral="1"\] \[data-sidebar-right-panel="fullscreen"\]/.test(css));
    assert.ok(/\[data-sidebar-right-panel\]\s*\{\s*background:\s*transparent;\s*\}/.test(css));
    assert.ok(/\[data-sidebar-right-panel\]\[data-sidebar-right-open\]\s*:is\(\[data-dockkit-host="dock"\], \[data-dockkit-empty\]\)\s*\{\s*background:\s*var\(--dsh-ui-panel\)/.test(css));
    assert.ok(!/\.P3OORG_panel/.test(css), 'The dock positioning container must stay transparent');
    assert.match(css, /--dsh-ui-canvas:\s*#f6f6f4/);
    assert.match(css, /--dsh-ui-sidebar:\s*#f6f6f4/);
    assert.match(css, /--dsh-ui-panel:\s*#fafaf8/);
    assert.match(css, /--dsh-ui-selected:\s*#ebebea/);
    assert.match(css, /--dsh-ui-text:\s*#2d2d2b/);
    assert.match(css, /--dsh-ui-muted:\s*#777775/);
    assert.match(css, /\.dsh-ui-menu-pin\s*\{[^{}]*margin-inline-start:\s*auto/);
    assert.match(
      css,
      /\.dsh-ui-rail-menu \.dsh-ui-menu-pin .dsh-ui-dsl-icon,[\s\S]*?width:\s*14px[\s\S]*?height:\s*14px/,
      '图钉尺寸对齐宿主菜单的 14px',
    );
    assert.match(
      css,
      /\.dsh-ui-menu-pin::after\s*\{[\s\S]*?left:\s*calc\(100% \+ 6px\)/,
      '固定提示气泡要落在图钉右侧，和 Codex 的菜单一致',
    );
    assert.match(
      css,
      /:is\(\.dsh-ui-rail-menu-extensions, \.dsh-ui-rail-menu-account\)\s*\{\s*overflow:\s*visible/,
      '菜单不能裁掉伸出外侧的气泡',
    );
    assert.doesNotMatch(css, /rotate\(/, 'Chevron direction must live in the path, not in CSS transforms');
    assert.ok(
      /body\[data-dsh-ui-neutral="1"\]\s*svg\.dsh-ui-chevron\s*\{[^{}]*transform:\s*none/.test(css),
      'Chevron orientation must be locked against host transforms',
    );
    assert.match(
      css,
      /body\[data-dsh-ui-background="canvas"\][\s\S]*?--dsh-ui-art:\s*linear-gradient\(160deg, #fafaf9, #f6f6f4 58%, #f4f4f2\)/,
    );
    assert.match(css, /\.launcher-settings__tabs\s*\{[^{}]*width:\s*188px/);
    assert.match(css, /\.dsh-pm-rail-item\.on\s*\{[^{}]*background:\s*var\(--dsh-ui-selected\)/);
    assert.match(css, /\.dsh-ui-mcp button\s*\{[^{}]*border:\s*1px solid var\(--dsh-ui-border\)/);
    assert.match(css, /backdrop-filter:\s*none/);

    const palettes = [...css.matchAll(/^(body(?:\[data-ds-dark-theme\]|:not\(\[data-ds-dark-theme\]\)))\[data-dsh-ui-background="([^"]+)"\],/gm)].filter(match => match[2] !== 'photo');
    assert.equal(palettes.length, 32);
    for (const scheme of new Set(palettes.map(match => match[1]))) {
      assert.equal(new Set(palettes.filter(match => match[1] === scheme).map(match => match[2])).size, 16);
    }

    // 同一层内不允许出现重复选择器：跨层覆盖是刻意的，同层重复则会让
    // 「改了一处却被后面悄悄盖掉」的问题再次发生。
    const repeated = findDuplicateSelectors(css).map(entry => `${entry.key} @ ${entry.lines.join(', ')}`);
    assert.deepEqual(repeated, [], `同一层内不应重复声明选择器：\n${repeated.join('\n')}`);

    const rejected = await fetchStyles({ method: 'POST' });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get('allow'), 'GET');
    dispose();
    assert.equal((await fetchStyles()).status, 404);
  });
});

test('stylesheet read failure sends an actual 500 instead of breaking the connection', async () => {
  await withHost(async fetchStyles => {
    const response = await fetchStyles();
    assert.equal(response.status, 500);
    assert.equal(await response.text(), '');
  }, async () => { throw Object.assign(new Error('private path'), { code: 'ENOENT' }); });
  await withHost(async fetchStyles => {
    assert.equal((await fetchStyles()).status, 500);
  }, async () => { throw new Error('private path'); });
});
