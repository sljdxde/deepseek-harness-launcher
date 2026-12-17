const { chromium } = require('playwright');
const path = require('node:path');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('file://' + path.resolve('index.html'));
  await page.waitForSelector('.feed-card');

  // 1 首屏推荐流
  check('首屏展示推荐流卡片', (await page.locator('.feed-card').count()) === 5, `${await page.locator('.feed-card').count()} 条`);
  check('顶部有「为你推荐」标题', (await page.locator('.heading').textContent()).includes('为你推荐'));

  // 2 无限滚动
  const before = await page.locator('.feed-card').count();
  await page.locator('#feed').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(700);
  const after = await page.locator('.feed-card').count();
  check('滚动到底自动加载下一批', after > before, `${before} -> ${after}`);

  // 3 不重复曝光
  const names = await page.locator('.card-title').allTextContents();
  check('流内无重复插件', new Set(names).size === names.length, `${names.length} 条 / ${new Set(names).size} 唯一`);

  // 4 安装
  const installBtn = page.locator('.install-btn').first();
  const installTarget = await installBtn.getAttribute('data-id');
  await installBtn.click();
  await page.waitForTimeout(200);
  const stillHas = await page.locator(`.install-btn[data-id="${installTarget}"]`).count();
  check('安装后卡片变为已安装', stillHas === 0);

  // 5 喜欢 / 不感兴趣（互斥 + 反馈）
  const like = page.locator('[data-like]').first();
  const dislike = page.locator('[data-dislike]').first();
  await like.click();
  await page.waitForTimeout(150);
  check('喜欢按钮进入选中态', (await like.getAttribute('aria-pressed')) === 'true');
  check('喜欢有 toast 反馈', await page.locator('.toast').count() === 1);
  const sameCardDislike = page.locator('.feed-card').first().locator('[data-dislike]');
  check('喜欢与不感兴趣互斥', (await sameCardDislike.getAttribute('aria-pressed')) === 'false');
  await sameCardDislike.click();
  await page.waitForTimeout(150);
  check('不感兴趣进入选中态', (await sameCardDislike.getAttribute('aria-pressed')) === 'true');
  check('喜欢被取消选中', (await like.getAttribute('aria-pressed')) === 'false');

  // 6 换一批
  const beforeShuffle = await page.locator('.feed-card').count();
  await page.locator('#shuffleBtn').click();
  await page.waitForTimeout(700);
  check('换一批重新加载推荐', (await page.locator('.feed-card').count()) === 5, `之前 ${beforeShuffle}`);
  check('换一批保留画像文案', (await page.locator('#feedMeta').textContent()).includes('口味'));

  // 7 搜索
  await page.locator('#searchInput').fill('番茄');
  await page.waitForTimeout(800);
  check('搜索过滤出匹配项', (await page.locator('.card-title').first().textContent()).includes('番茄'));
  await page.locator('#searchInput').fill('');
  await page.waitForTimeout(800);
  check('清空搜索恢复流', (await page.locator('.feed-card').count()) >= 5);

  // 8 口味画像
  await page.locator('#tasteBtn').click();
  await page.waitForTimeout(300);
  check('口味画像抽屉可打开', await page.locator('#tasteDrawer').isVisible());
  check('画像含分类倾向条', (await page.locator('.profile-row').count()) === 6);
  check('画像含统计数字', (await page.locator('.stat-box').count()) === 4);
  check('画像含清空入口', (await page.locator('#clearTaste').count()) === 1);
  await page.locator('#clearTaste').click();
  await page.waitForTimeout(300);
  check('清空画像后统计归零', (await page.locator('.stat-box').first().locator('b').textContent()).trim() === '0');

  // 9 全屏
  await page.keyboard.press('Escape');
  await page.locator('#fullBtn').click();
  check('可切换全屏', await page.locator('#panel').evaluate(e => e.classList.contains('full')));
  await page.locator('#fullBtn').click();
  check('可退出全屏', !(await page.locator('#panel').evaluate(e => e.classList.contains('full'))));

  // 10 左栏
  check('左栏四项保留', (await page.locator('.rail-item').count()) === 4);
  await page.locator('.rail-item').nth(2).click();
  await page.waitForTimeout(150);
  check('切换左栏有反馈', await page.locator('.toast').count() === 1);

  check('无 JS 报错', errors.length === 0, errors.join('; ') || '0 条');
  await page.screenshot({ path: 'screenshot-final.png' });
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) { console.error('失败：', failed.map(f => f.name).join(', ')); process.exit(1); }
  console.log('ALL CHECKS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
