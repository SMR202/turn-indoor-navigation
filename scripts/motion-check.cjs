// Measures how the visitor app's map moves, in a real browser: evenness of the dot, cuts of the
// camera, and what a zoom, a drag and a sheet drag do. Needs a running server build:
//   npm run build:server, start it, then: node scripts/motion-check.cjs http://localhost:8099
// Software rendering draws fewer frames than a phone, so it judges motion, not frame rate.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- also found when installed globally
const { chromium } = require('playwright');

const url = process.argv[2] ?? 'http://localhost:8099';
const round = (v, d = 2) => Number(v.toFixed(d));

async function record(page, ms, act) {
  await page.evaluate(() => {
    const m = globalThis.__turnMap;
    const rows = (globalThis.__rows = []);
    globalThis.__stop = false;
    const user = m.getSource('user');
    if (!user.__spied) {
      const set = user.setData.bind(user);
      user.setData = (d, ...rest) => {
        const dot = d.features?.find((f) => f.properties.part === 'dot');
        globalThis.__dot = dot?.geometry.coordinates ?? null;
        return set(d, ...rest);
      };
      user.__spied = true;
    }
    const frame = (t) => {
      const c = m.getCenter();
      const d = globalThis.__dot;
      const s = d ? m.project(d) : null;
      rows.push({
        t,
        cx: c.lng * 111320,
        cy: c.lat * 111320,
        x: d ? d[0] * 111320 : null,
        y: d ? d[1] * 111320 : null,
        sx: s?.x ?? null,
        sy: s?.y ?? null,
        b: m.getBearing(),
        z: m.getZoom(),
        p: m.getPitch(),
      });
      if (!globalThis.__stop) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await act?.();
  await page.waitForTimeout(ms);
  return page.evaluate(() => {
    globalThis.__stop = true;
    return globalThis.__rows;
  });
}
/** Speeds over ~100 ms windows, so a slow frame does not read as a stop. */
function speeds(rows, x, y) {
  const out = [];
  for (let i = 0, j = 0; j < rows.length; j++) {
    while (rows[j].t - rows[i].t > 100) i++;
    if (
      rows[j].t - rows[i].t < 60 ||
      rows[i][x] === null ||
      rows[j][x] === null
    )
      continue;
    out.push(
      (Math.hypot(rows[j][x] - rows[i][x], rows[j][y] - rows[i][y]) /
        (rows[j].t - rows[i].t)) *
        1000,
    );
  }
  return out;
}
const variation = (v) => {
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) / m;
};
const biggest = (rows, k) =>
  Math.max(...rows.slice(1).map((r, i) => Math.abs(r[k] - rows[i][k])));

(async () => {
  const browser = await chromium.launch({
    args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
  });
  const open = async () => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(9000);
    await page.addInitScript(() => (globalThis.__turnDebug = true));
    await page.goto(`${url}/v/turn-demo-centre?anchor=entrance-qr`);
    await page.waitForFunction(() => globalThis.__turnMap?.loaded());
    await page.waitForTimeout(1200);
    return page;
  };
  const result = {};

  // A preview walk to a far place: the dot, then the camera.
  const page = await open();
  await page
    .getByPlaceholder(/Search/)
    .first()
    .click();
  await page.keyboard.type('terrace');
  await page.waitForTimeout(600);
  await page.getByText('East Terrace').last().click();
  await page.waitForTimeout(900);
  await page.getByRole('button', { name: 'Directions' }).click();
  await page.waitForTimeout(1200);
  const walk = await record(page, 11000, () =>
    page.getByRole('button', { name: 'Preview' }).click(),
  );
  const steady = walk.filter((r) => r.t - walk[0].t > 5000);
  result.framesPerSecond = round(
    (walk.length / (walk.at(-1).t - walk[0].t)) * 1000,
    0,
  );
  result.dotSpeedVariation = round(variation(speeds(steady, 'x', 'y')));
  const v = speeds(steady, 'x', 'y').sort((a, b) => a - b);
  result.dotSpeed = [round(v[0]), round(v.at(-1))];
  // How far the dot strays from its place on the screen once followed (pixels).
  const sx = steady.map((r) => r.sx);
  const sy = steady.map((r) => r.sy);
  result.dotDriftPx = [
    round(Math.max(...sx) - Math.min(...sx), 1),
    round(Math.max(...sy) - Math.min(...sy), 1),
  ];
  // The largest move of the view in one frame while the camera takes over (metres, degrees).
  const start = walk.filter((r) => r.t - walk[0].t < 3000);
  result.takeOverCutMetres = round(
    Math.max(biggest(start, 'cx'), biggest(start, 'cy')),
  );

  // Zooming while followed.
  const zoomed = await record(page, 1200, async () => {
    await page.mouse.move(120, 330);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(40);
    }
  });
  result.zoomedBy = round(zoomed.at(-1).z - zoomed[0].z);
  result.followsAfterZoom = !(await page
    .getByText('Re-centre')
    .isVisible()
    .catch(() => false));

  // Dragging away.
  const dragged = await record(page, 500, async () => {
    await page.mouse.move(180, 400);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(180 - i * 12, 400);
      await page.waitForTimeout(25);
    }
    await page.mouse.up();
  });
  result.draggedMetres = round(
    Math.hypot(
      dragged.at(-1).cx - dragged[0].cx,
      dragged.at(-1).cy - dragged[0].cy,
    ),
  );
  result.offersRecentre = await page.getByText('Re-centre').isVisible();
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
