import { expect, test } from '@playwright/test';
import { makeZip } from '../src/test/zipFixture';
import { PNG_2x2 } from './fixtures/pixel';
import { seal, SESSION_COOKIE } from '../worker/session';
import { callTool, enterOwnerKey, openNewMap, settled } from './helpers';

// The same sandbox Notion puts on a generic /embed iframe (observed on a public notion.site page, 2026-11-12).
const NOTION_SANDBOX =
  'allow-scripts allow-popups allow-top-navigation-by-user-activation allow-forms allow-same-origin allow-storage-access-by-user-activation allow-popups-to-escape-sandbox';

const hexToRgb = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16),
];

test('create a map, edit it, reload it, and see it inside a Notion-like embed', async ({ page, baseURL }) => {
  await page.goto('/');
  await enterOwnerKey(page);
  await page.getByRole('button', { name: 'New map' }).click();
  await page.waitForURL(/\/e\/[A-Za-z0-9_-]{21}$/);
  const id = page.url().split('/e/')[1];
  await expect(page.locator('g.topic')).toHaveCount(1);

  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('First idea');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('中文也可以');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.locator('g.topic text', { hasText: '中文也可以' })).toBeVisible();

  await page.setContent(
    `<iframe src="${baseURL}/m/${id}" sandbox="${NOTION_SANDBOX}" style="width:900px;height:500px;border:0"></iframe>`,
  );
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('g.topic')).toHaveCount(3);
  await expect(frame.getByText('View only')).toBeVisible();
  await expect(frame.getByRole('link', { name: 'Edit in a tab ↗' })).toHaveAttribute('target', '_blank');
});

test('PNG export draws with the embedded hand-drawn fonts', async ({ page }) => {
  await page.goto('/');
  const differ = await page.evaluate(`(async () => {
    const io = await import('/src/io/exportImage.ts');
    const { computeLayout } = await import('/src/layout/map.ts');
    const measure = (t, s) => t.length * s * 0.6;
    const layout = computeLayout({ id: 'r', text: 'Handwriting 中文', children: [] }, measure);
    const withFonts = await io.buildSvg(layout, io.visibleText(layout));
    const withoutFonts = withFonts.replace(/<style>[\\s\\S]*?<\\/style>/, '<style></style>');
    const toDataUrl = (blob) => new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.readAsDataURL(blob);
    });
    const a = await toDataUrl(await io.svgToPng(withFonts));
    const b = await toDataUrl(await io.svgToPng(withoutFonts));
    return a !== b;
  })()`);
  expect(differ).toBe(true);
});

test('the org chart and a pasted outline survive a reload and show in the view', async ({ page }) => {
  const id = await openNewMap(page);
  await page.getByRole('button', { name: 'Org chart' }).click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', '- Alpha\n  - Alpha 1\n- Beta');
    // Firefox's ClipboardEvent constructor ignores `clipboardData`, so it is attached as a property instead.
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: data });
    window.dispatchEvent(paste);
  });
  await expect(page.locator('g.topic')).toHaveCount(4);
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.reload();
  await expect(page.getByRole('button', { name: 'Org chart' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('g.topic')).toHaveCount(4);

  await page.goto(`/m/${id}`);
  await expect(page.locator('g.topic')).toHaveCount(4);
  // Read all three positions in one synchronous snapshot: a refit after the fonts load cannot land between them.
  const top = await page.evaluate(() => {
    const y = (label: string) =>
      [...document.querySelectorAll('svg text')].find((e) => e.textContent === label)!.getBoundingClientRect().y;
    return { root: y('Central topic'), alpha: y('Alpha'), alpha1: y('Alpha 1'), beta: y('Beta') };
  });
  // In the mind-map layout all four sit on about one line (Alpha right, Beta left, Alpha 1 beside Alpha).
  expect(top.alpha - top.root).toBeGreaterThan(40); // first level below the root (org: ~170 px, mind map: ~6 px)
  expect(top.alpha1 - top.alpha).toBeGreaterThan(40); // stacked under its parent (org: ~77 px)
  expect(Math.abs(top.alpha - top.beta)).toBeLessThan(2); // first level shares a row
});

test('importance, priority, marker and note survive a reload and show in the view', async ({ page }) => {
  const id = await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(2);
  await page.getByRole('button', { name: 'Key', exact: true }).click();
  await page.keyboard.press('Alt+Digit2');
  await page.getByRole('button', { name: 'Marker 💡' }).click();
  await page.getByLabel('Note').fill('Remember this');
  await page.getByLabel('Note').blur();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const check = async () => {
    const alpha = page.locator('g.topic', { has: page.locator('text', { hasText: '💡 Alpha' }) });
    await expect(alpha).toHaveCount(1);
    await expect(alpha.locator('g.badge text')).toHaveText('2');
    await expect(alpha.locator('g.note-icon title')).toHaveText('Remember this');
    await expect(alpha.locator('text[stroke]').first()).toBeAttached(); // Key text is outlined
  };
  await page.reload();
  await check();
  await page.goto(`/m/${id}`);
  await check();

  // In the view a click on the note icon opens the whole note in a card; Escape puts it away.
  await page.locator('g.note-icon').click();
  const card = page.locator('.note-card');
  await expect(card.locator('.note-text')).toHaveText('Remember this');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // The card stays with its icon when the map moves without a press (zooming with ⌘/Ctrl and the wheel; the
  // map is also refitted when the fonts arrive or the page is resized). A press anywhere else closes it.
  await page.locator('g.note-icon').click();
  const iconBox = async () => (await page.locator('g.note-icon').boundingBox())!;
  const placed = async () => {
    const [i, c] = [await iconBox(), (await card.boundingBox())!];
    return { dx: c.x - i.x, dy: c.y - (i.y + i.height) };
  };
  const start = await placed();
  const iconBefore = await iconBox();
  // A small zoom around a point left of the icon: the icon moves right a little but stays on the page.
  await page.mouse.move(iconBefore.x - 120, iconBefore.y);
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -20);
  await page.keyboard.up('ControlOrMeta');
  await expect.poll(async () => (await iconBox()).x).not.toBeCloseTo(iconBefore.x, 0);
  await expect(card).toBeVisible();
  const end = await placed();
  expect(Math.abs(end.dx - start.dx)).toBeLessThan(2);
  expect(Math.abs(end.dy - start.dy)).toBeLessThan(2);
  await page.mouse.click(20, 400);
  await expect(card).toHaveCount(0);
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } });

  test('a tap on the note icon in the view shows the note, and a tap elsewhere puts it away', async ({ page }) => {
    const id = await openNewMap(page);
    await page.keyboard.press('Tab');
    await page.keyboard.type('Alpha');
    await page.keyboard.press('Enter');
    await expect(page.locator('g.topic')).toHaveCount(2);
    // The Details panel starts folded on a screen this narrow.
    const details = page.getByRole('button', { name: 'Show topic details' });
    if (await details.isVisible()) await details.click();
    const note = 'Gate B12, boards at 9:40. Bring the printed ticket and the passport; the desk closes forty minutes before.';
    await page.getByLabel('Note').fill(note);
    await page.getByLabel('Note').blur();
    // The badge can still read "Saved" from the save before, so ask the server whether the note has arrived.
    await expect
      .poll(async () => (await (await page.request.get(`/api/maps/${id}`)).json()).root.children[0]?.note, { timeout: 10_000 })
      .toBe(note);

    await page.goto(`/m/${id}`);
    // The map is redrawn and refitted once its fonts arrive: read the icon's place after that has settled.
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const iconRect = page.locator('g.note-icon rect');
    let icon = (await iconRect.boundingBox())!;
    await expect
      .poll(async () => {
        const now = await iconRect.boundingBox();
        const same = !!now && !!icon && Math.abs(now.x - icon.x) < 0.5 && Math.abs(now.y - icon.y) < 0.5;
        if (now) icon = now;
        return same;
      })
      .toBe(true);
    await page.touchscreen.tap(icon.x + icon.width / 2, icon.y + icon.height / 2);
    const card = page.locator('.note-card');
    await expect(card.locator('.note-text')).toHaveText(note);
    // The icon sits near the right edge of this narrow page. The card is still full width (320 px, the most
    // it takes), not squeezed into the space right of the icon, and stays inside the page with 8 px to spare.
    const box = (await card.boundingBox())!;
    expect(icon.x).toBeGreaterThan(250);
    expect(box.width).toBeGreaterThanOrEqual(319);
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(390 - 7);
    expect(box.y + box.height).toBeLessThanOrEqual(700 - 7);
    await page.touchscreen.tap(20, 680);
    await expect(card).toHaveCount(0);
  });

  test('in the editor, a tap on the background selects nothing, and a tap on a topic selects it again', async ({ page }) => {
    await openNewMap(page);
    const selected = page.locator('g.topic.selected');
    await expect(selected).toHaveCount(1);
    const central = (await page.locator('g.topic rect.hit').boundingBox())!;
    // A point on the bare canvas, above the central topic.
    const away = { x: central.x + central.width / 2, y: central.y - 70 };
    expect(await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return !!el?.closest('svg[role="img"]') && !el.closest('g.topic');
    }, away)).toBe(true);
    await page.touchscreen.tap(away.x, away.y);
    await expect(selected).toHaveCount(0);
    await page.touchscreen.tap(central.x + central.width / 2, central.y + central.height / 2);
    await expect(selected).toHaveCount(1);
  });
});

test('a link made with Cmd/Ctrl K survives a reload and opens from the view', async ({ page, context }) => {
  await context.route('https://example.com/**', (r) => r.fulfill({ body: 'ok', contentType: 'text/plain' }));
  const id = await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Read the docs');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('example.com/docs');
  await page.keyboard.press('Enter'); // applies the link
  await page.keyboard.press('Enter'); // commits the topic
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.reload();
  await expect(page.locator('g.topic a', { hasText: 'docs' })).toHaveAttribute('href', 'https://example.com/docs');
  await page.goto(`/m/${id}`);
  const popup = context.waitForEvent('page');
  await page.locator('g.topic a', { hasText: 'docs' }).click();
  await (await popup).waitForURL('https://example.com/docs');
  await expect(page).toHaveURL(new RegExp(`/m/${id}$`)); // opened in a new tab; the view itself did not navigate
});

test('drag-to-move finds its drop target in a real browser (O1)', async ({ page }) => {
  await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await page.locator('g.topic', { has: page.locator('text', { hasText: 'Central topic' }) }).click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Beta');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const alpha = page.locator('g.topic', { has: page.locator('text', { hasText: 'Alpha' }) });
  const beta = page.locator('g.topic', { has: page.locator('text', { hasText: 'Beta' }) });
  const alphaBox = (await alpha.boundingBox())!;
  const betaBox = (await beta.boundingBox())!;
  const start = { x: betaBox.x + betaBox.width / 2, y: betaBox.y + betaBox.height / 2 };
  const end = { x: alphaBox.x + alphaBox.width / 2, y: alphaBox.y + alphaBox.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await page.mouse.move(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t);
  }
  await page.mouse.up();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.getByRole('button', { name: 'Outline' }).click();
  const outline = await page.locator('textarea[aria-label="Outline text"]').inputValue();
  expect(outline).toMatch(/- Alpha\n {2}- Beta\n/);
});

/** Adds main branches with these names to a new map, one below the other. */
async function addMainBranches(page: import('@playwright/test').Page, names: string[]): Promise<void> {
  await page.keyboard.press('Tab');
  for (const [i, name] of names.entries()) {
    if (i > 0) await page.keyboard.press('Enter'); // a new sibling below
    await page.keyboard.type(name);
    await page.keyboard.press('Enter');
  }
  await expect(page.locator('g.topic')).toHaveCount(names.length + 1);
}

test('a topic dragged to the edge of another one goes next to it, and ⌘/Ctrl ↑ ↓ move it among its siblings', async ({ page }) => {
  await openNewMap(page);
  const names = ['Alpha', 'Beta', 'Gamma'];
  await addMainBranches(page, names);
  await page.getByRole('button', { name: 'Logic chart' }).click();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const box = async (text: string) => (await page.locator('g.topic', { has: page.locator('text', { hasText: text }) }).locator('rect.hit').boundingBox())!;
  /** The branches from top to bottom, as drawn. */
  const fromTop = async () => {
    const ys = new Map<string, number>();
    for (const name of names) ys.set(name, (await box(name)).y);
    return [...names].sort((p, q) => ys.get(p)! - ys.get(q)!);
  };
  expect(await fromTop()).toEqual(['Alpha', 'Beta', 'Gamma']);

  // Drag Gamma to the top edge of Alpha: a line shows the place, and Alpha is not marked as a new parent.
  const [alpha, gamma] = [await box('Alpha'), await box('Gamma')];
  const end = { x: alpha.x + alpha.width / 2, y: alpha.y + alpha.height * 0.15 };
  await page.mouse.move(gamma.x + gamma.width / 2, gamma.y + gamma.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 10 });
  await expect(page.locator('g.drop-line line')).toHaveCount(1);
  await expect(page.locator('g.topic.drop')).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator('g.drop-line line')).toHaveCount(0);
  await expect.poll(fromTop).toEqual(['Gamma', 'Alpha', 'Beta']);

  // Gamma is still the selected topic: the keys move it one place at a time, and stop at the end.
  await page.keyboard.press('ControlOrMeta+ArrowDown');
  await expect.poll(fromTop).toEqual(['Alpha', 'Gamma', 'Beta']);
  await page.keyboard.press('ControlOrMeta+ArrowDown');
  await page.keyboard.press('ControlOrMeta+ArrowDown');
  await expect.poll(fromTop).toEqual(['Alpha', 'Beta', 'Gamma']);
  await page.keyboard.press('ControlOrMeta+ArrowUp');
  await expect.poll(fromTop).toEqual(['Alpha', 'Gamma', 'Beta']);
  // ⌘/Ctrl ← does nothing in a logic chart, and does not take the browser back either.
  await page.keyboard.press('ControlOrMeta+ArrowLeft');
  await expect(page).toHaveURL(/\/e\//);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(fromTop).toEqual(['Alpha', 'Beta', 'Gamma']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(fromTop).toEqual(['Alpha', 'Gamma', 'Beta']);

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(4);
  expect(await fromTop()).toEqual(['Alpha', 'Gamma', 'Beta']);
  await page.getByRole('button', { name: 'Outline' }).click();
  expect(await page.locator('textarea[aria-label="Outline text"]').inputValue()).toMatch(/- Alpha\n- Gamma\n- Beta\n/);
});

test('org chart: the main branches are reordered by their left and right edges, and with ⌘/Ctrl ← →', async ({ page }) => {
  await openNewMap(page);
  const names = ['Alpha', 'Beta', 'Gamma'];
  await addMainBranches(page, names);
  await page.getByRole('button', { name: 'Org chart' }).click();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const box = async (text: string) => (await page.locator('g.topic', { has: page.locator('text', { hasText: text }) }).locator('rect.hit').boundingBox())!;
  const fromLeft = async () => {
    const xs = new Map<string, number>();
    for (const name of names) xs.set(name, (await box(name)).x);
    return [...names].sort((p, q) => xs.get(p)! - xs.get(q)!);
  };
  expect(await fromLeft()).toEqual(['Alpha', 'Beta', 'Gamma']);

  // Drag Gamma to the left edge of Alpha.
  const [alpha, gamma] = [await box('Alpha'), await box('Gamma')];
  await page.mouse.move(gamma.x + gamma.width / 2, gamma.y + gamma.height / 2);
  await page.mouse.down();
  await page.mouse.move(alpha.x + alpha.width * 0.12, alpha.y + alpha.height / 2, { steps: 10 });
  await expect(page.locator('g.drop-line line')).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(fromLeft).toEqual(['Gamma', 'Alpha', 'Beta']);

  await page.keyboard.press('ControlOrMeta+ArrowRight');
  await expect.poll(fromLeft).toEqual(['Alpha', 'Gamma', 'Beta']);
  await page.keyboard.press('ControlOrMeta+ArrowDown'); // side by side: up and down do nothing here
  await page.keyboard.press('ControlOrMeta+ArrowLeft');
  await page.keyboard.press('ControlOrMeta+ArrowLeft'); // already first
  await expect.poll(fromLeft).toEqual(['Gamma', 'Alpha', 'Beta']);
  await expect(page).toHaveURL(/\/e\//);

  // With a header button focused, ⌘/Ctrl ← still moves the branch and does not take the browser back.
  await page.locator('g.topic', { has: page.locator('text', { hasText: 'Beta' }) }).click();
  await page.getByRole('button', { name: 'Details', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+ArrowLeft');
  await expect.poll(fromLeft).toEqual(['Gamma', 'Beta', 'Alpha']);
  await expect(page).toHaveURL(/\/e\//);

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(4);
  expect(await fromLeft()).toEqual(['Gamma', 'Beta', 'Alpha']);
});

test('map layout: a main branch put on the other side of the central topic stays there, also after a reload and in the view', async ({ page }) => {
  const id = await openNewMap(page);
  await addMainBranches(page, ['Alpha', 'Beta', 'Gamma', 'Delta']);
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const box = async (text: string) => (await page.locator('g.topic', { has: page.locator('text', { hasText: text }) }).locator('rect.hit').boundingBox())!;
  /**
   * Which side of the central topic each branch is on. Null while the map is being drawn anew after a
   * change and a topic is not on the page for a moment: a poll then asks again.
   */
  const sides = async () => {
    try {
      const root = await box('Central topic');
      const out: Record<string, string> = {};
      for (const name of ['Alpha', 'Beta', 'Gamma', 'Delta']) out[name] = (await box(name)).x < root.x ? 'left' : 'right';
      return out;
    } catch {
      return null;
    }
  };
  // Balanced automatically: the first two on the right, the rest on the left.
  expect(await sides()).toEqual({ Alpha: 'right', Beta: 'right', Gamma: 'left', Delta: 'left' });

  // Drop Alpha on the left half of the central topic.
  const [alpha, root] = [await box('Alpha'), await box('Central topic')];
  await page.mouse.move(alpha.x + alpha.width / 2, alpha.y + alpha.height / 2);
  await page.mouse.down();
  await page.mouse.move(root.x + root.width * 0.25, root.y + root.height / 2, { steps: 10 });
  await expect(page.locator('g.topic.drop')).toHaveCount(1);
  await page.mouse.up();
  // Alpha is on the left now, and Beta did not follow it or get company: the sides are fixed.
  await expect.poll(sides).toEqual({ Alpha: 'left', Beta: 'right', Gamma: 'left', Delta: 'left' });

  // The keys do the same: → takes the selected branch (Alpha) back to the right, ← to the left again.
  await page.keyboard.press('ControlOrMeta+ArrowRight');
  await expect.poll(sides).toEqual({ Alpha: 'right', Beta: 'right', Gamma: 'left', Delta: 'left' });
  await page.keyboard.press('ControlOrMeta+ArrowLeft');
  await expect.poll(sides).toEqual({ Alpha: 'left', Beta: 'right', Gamma: 'left', Delta: 'left' });
  await expect(page).toHaveURL(/\/e\//); // ⌘← moved the branch, not the browser

  // A new branch made next to Beta stays on Beta's side.
  await page.locator('g.topic', { has: page.locator('text', { hasText: 'Beta' }) }).click();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Epsilon');
  await page.keyboard.press('Enter');
  const epsilonSide = async () => ((await box('Epsilon')).x < (await box('Central topic')).x ? 'left' : 'right');
  await expect.poll(epsilonSide).toBe('right');

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(6);
  expect(await sides()).toEqual({ Alpha: 'left', Beta: 'right', Gamma: 'left', Delta: 'left' });
  await page.goto(`/m/${id}`);
  await expect(page.locator('g.topic')).toHaveCount(6);
  expect(await sides()).toEqual({ Alpha: 'left', Beta: 'right', Gamma: 'left', Delta: 'left' });
  expect(await epsilonSide()).toBe('right');
});

test('the left button drags a selection box over several topics; the right button moves the canvas', async ({ page }) => {
  await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Beta');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(3);
  // Logic chart: both topics sit to the right of the central one, with clear background around them.
  await page.getByRole('button', { name: 'Logic chart' }).click();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  const box = async (text: string) => (await page.locator('g.topic', { has: page.locator('text', { hasText: text }) }).locator('rect.hit').boundingBox())!;
  const [a, b] = [await box('Alpha'), await box('Beta')];
  const from = { x: Math.min(a.x, b.x) - 14, y: Math.min(a.y, b.y) - 14 };
  const to = { x: Math.max(a.x + a.width, b.x + b.width) + 14, y: Math.max(a.y + a.height, b.y + b.height) + 14 };
  // The drag starts on the bare canvas, not on a topic or a panel.
  expect(await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('svg[role="img"]') && !el.closest('g.topic');
  }, from)).toBe(true);
  const central = await box('Central topic');

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await expect(page.locator('.select-box')).toBeVisible();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('.select-box')).toBeHidden();
  await expect(page.locator('g.topic.selected')).toHaveCount(2);
  await expect(page.locator('[aria-label="Topic details"] h2')).toHaveText('2 topics selected');
  expect(await box('Central topic')).toEqual(central); // the canvas stayed where it was

  // One change reaches both, one Delete removes both, and one undo brings both back.
  await page.keyboard.press('Alt+1');
  await expect(page.locator('g.topic g.badge')).toHaveCount(2);
  await page.keyboard.press('Delete');
  await expect(page.locator('g.topic')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('g.topic')).toHaveCount(3);

  // The right button moves the canvas, even when the drag starts on a topic, and moves no topic.
  const before = await box('Central topic');
  const grab = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(grab.x + 90, grab.y + 40, { steps: 5 });
  await page.mouse.up({ button: 'right' });
  const after = await box('Central topic');
  expect(Math.abs(after.x - before.x - 90)).toBeLessThan(1);
  expect(Math.abs(after.y - before.y - 40)).toBeLessThan(1);
  await page.getByRole('button', { name: 'Outline' }).click();
  expect(await page.locator('textarea[aria-label="Outline text"]').inputValue()).toMatch(/^# Central topic\n[\s\S]*- .*Alpha\n- .*Beta\n/); // both still under the central topic, in order
});

test('a click on the background selects nothing: keys then change no topic, and an arrow key goes back to the last topic', async ({ page }) => {
  await openNewMap(page);
  await addMainBranches(page, ['Alpha', 'Beta']);
  // Logic chart: both topics sit to the right of the central one, with clear background below them.
  await page.getByRole('button', { name: 'Logic chart' }).click();
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  const details = page.getByRole('button', { name: 'Show topic details' });
  if (await details.isVisible()) await details.click();

  const topic = (text: string) => page.locator('g.topic', { has: page.locator('text', { hasText: text }) });
  const box = async (text: string) => (await topic(text).locator('rect.hit').boundingBox())!;
  const selected = page.locator('g.topic.selected');
  const panel = page.locator('[aria-label="Topic details"]');
  const beta = await box('Beta');
  // A point on the bare canvas, below the lowest topic.
  const away = { x: beta.x + beta.width / 2, y: beta.y + beta.height + 90 };
  expect(await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('svg[role="img"]') && !el.closest('g.topic');
  }, away)).toBe(true);

  await topic('Alpha').click();
  await expect(selected).toHaveCount(1);
  await expect(panel.locator('.topic-title')).toHaveText('Alpha');
  await page.mouse.click(away.x, away.y);
  await expect(selected).toHaveCount(0);
  await expect(panel).toContainText('No topic selected');
  await expect(page.getByRole('button', { name: '+ Child' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '+ Sibling' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();

  // No topic to act on: nothing is added, removed or opened for typing.
  for (const key of ['Tab', 'Enter', 'Delete', 'Backspace', 'x', 'F2']) await page.keyboard.press(key);
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.locator('textarea.inline-editor')).toHaveCount(0);
  await expect(selected).toHaveCount(0);

  // An arrow key selects the topic that was selected last; the next one moves on from it.
  await page.keyboard.press('ArrowDown');
  await expect(selected).toHaveCount(1);
  await expect(panel.locator('.topic-title')).toHaveText('Alpha');
  await page.keyboard.press('ArrowDown');
  await expect(panel.locator('.topic-title')).toHaveText('Beta');

  // A click on the background while typing keeps the text and then selects nothing.
  await page.keyboard.press('F2');
  await page.keyboard.type('Beta two');
  await page.mouse.click(away.x, away.y);
  await expect(topic('Beta two')).toHaveCount(1);
  await expect(selected).toHaveCount(0);

  // A small box drawn on the bare canvas touches nothing and selects nothing either.
  await topic('Alpha').click();
  await expect(selected).toHaveCount(1);
  await page.mouse.move(away.x, away.y);
  await page.mouse.down();
  await page.mouse.move(away.x + 30, away.y + 20, { steps: 4 });
  await page.mouse.up();
  await expect(selected).toHaveCount(0);

  // Nothing of this is a change to the map: after a reload the topics are as they were typed.
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(topic('Beta two')).toHaveCount(1);
});

test('the editor box fits a long link, and the link field sits below it (I1)', async ({ page }) => {
  await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Read [the design spec](https://docs.example.com/superpowers/specs/2026-11-12-sketchmap-design.md) today');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.keyboard.press('F2'); // reopen the editor on the same (selected) topic
  const ta = page.locator('textarea.inline-editor');
  await expect(ta).toBeVisible();
  const fits = await ta.evaluate((el: HTMLTextAreaElement) => el.scrollHeight <= el.clientHeight + 1);
  expect(fits).toBe(true);

  await page.keyboard.press('ControlOrMeta+k');
  const field = page.locator('input[aria-label="Link URL"]');
  await expect(field).toBeVisible();
  const [fieldTop, taBottom] = await Promise.all([
    field.evaluate((el) => el.getBoundingClientRect().top),
    ta.evaluate((el) => el.getBoundingClientRect().bottom),
  ]);
  expect(fieldTop).toBeGreaterThanOrEqual(taBottom);
});

test('a link opens from inside a Notion-sandboxed iframe (pins allow-popups)', async ({ page, context, baseURL }) => {
  await context.route('https://example.com/**', (r) => r.fulfill({ body: 'ok', contentType: 'text/plain' }));
  const id = await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Read the docs');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('example.com/docs');
  await page.keyboard.press('Enter'); // applies the link
  await page.keyboard.press('Enter'); // commits the topic
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });

  await page.setContent(
    `<iframe src="${baseURL}/m/${id}" sandbox="${NOTION_SANDBOX}" style="width:900px;height:500px;border:0"></iframe>`,
  );
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('g.topic')).toHaveCount(2);
  const popup = context.waitForEvent('page');
  await frame.locator('g.topic a', { hasText: 'docs' }).click();
  await (await popup).waitForURL('https://example.com/docs');
});

test('an .xmind file imports as a new map, with links, notes and priority, and shows in the view', async ({ page }) => {
  await page.goto('/');
  await enterOwnerKey(page);
  const xmind = await makeZip([{ name: 'content.json', data: JSON.stringify([{
    id: 's', class: 'sheet', title: 'S', rootTopic: { id: 'r', title: 'Imported trip', structureClass: 'org.xmind.ui.logic.right', children: { attached: [
      { id: 'a', title: 'Booking', href: 'https://example.com/book', markers: [{ markerId: 'priority-2' }], notes: { plain: { content: 'Ask about breakfast' } } },
      { id: 'b', title: 'Packing', branch: 'folded', children: { attached: [{ id: 'b1', title: 'Socks' }] } },
    ] } },
  }]) }]);
  await page.locator('input[aria-label="XMind file"]').setInputFiles({ name: 'trip.xmind', mimeType: 'application/octet-stream', buffer: Buffer.from(xmind) });
  await expect(page.locator('.import-result')).toContainText('4 topics');
  await page.locator('.import-result a').click();
  await page.waitForURL(/\/e\//);
  await expect(page.getByRole('button', { name: 'Logic chart' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('g.topic')).toHaveCount(3); // Socks is folded away
  await expect(page.locator('g.topic a', { hasText: 'Booking' })).toHaveAttribute('href', 'https://example.com/book');
  await expect(page.locator('g.topic g.badge text')).toHaveText('2');
  await expect(page.locator('g.topic g.note-icon title')).toHaveText('Ask about breakfast');
  const id = page.url().split('/e/')[1];
  await page.goto(`/m/${id}`);
  await expect(page.locator('g.topic')).toHaveCount(3);
});

test('an image pasted from the clipboard, or dropped on a topic, lands on that topic', async ({ page }) => {
  await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(2);
  const ids = await page.locator('g.topic').evaluateAll((els) => els.map((el) => [el.textContent ?? '', el.getAttribute('data-id')!] as const));
  const alpha = ids.find(([text]) => text.includes('Alpha'))![1];
  const root = ids.find(([text]) => !text.includes('Alpha'))![1];

  const send = (kind: 'paste' | 'drop', topicId: string) => page.evaluate(({ kind, topicId, b64 }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'pic.png', { type: 'image/png' }));
    if (kind === 'paste') {
      const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: data }); // Firefox's constructor ignores it
      window.dispatchEvent(paste);
    } else {
      const hit = document.querySelector(`g.topic[data-id="${topicId}"] rect.hit`)!;
      hit.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    }
  }, { kind, topicId, b64: PNG_2x2.toString('base64') });

  await send('paste', alpha); // Alpha is the selected topic after Enter
  await expect(page.locator(`image.topic-image[data-id="${alpha}"]`)).toHaveCount(1);
  await send('drop', root); // a drop goes to the topic under it, not to the selection
  await expect(page.locator(`image.topic-image[data-id="${root}"]`)).toHaveCount(1);
  await expect(page.locator('image.topic-image')).toHaveCount(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('an .xmind file with an image imports the image too', async ({ page }) => {
  await page.goto('/');
  await enterOwnerKey(page);
  const xmind = await makeZip([
    { name: 'content.json', data: JSON.stringify([{
      id: 's', class: 'sheet', title: 'S',
      rootTopic: { id: 'r', title: 'With a picture', children: { attached: [{ id: 'a', title: 'Photo', image: { src: 'xap:resources/pic.png' } }] } },
    }]) },
    { name: 'resources/pic.png', data: new Uint8Array(PNG_2x2), deflate: false },
  ]);
  await page.locator('input[aria-label="XMind file"]').setInputFiles({ name: 'pic.xmind', mimeType: 'application/octet-stream', buffer: Buffer.from(xmind) });
  await expect(page.locator('.import-result')).toContainText('2 topics');
  await page.locator('.import-result a').click();
  await page.waitForURL(/\/e\//);
  const image = page.locator('image.topic-image');
  await expect(image).toHaveCount(1);
  const href = (await image.getAttribute('href'))!;
  expect(href).toMatch(/^\/img\/[A-Za-z0-9_-]{21}\/[A-Za-z0-9_-]{10}\.png$/);
  expect((await page.request.get(href)).status()).toBe(200);
});

test('an image added from the details panel survives a reload, shows in the view and is inlined in the SVG export; deleting the map deletes it', async ({ page }) => {
  const id = await openNewMap(page);

  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_2x2 });

  const image = page.locator('image.topic-image');
  await expect(image).toHaveCount(1);
  const href = (await image.getAttribute('href'))!;
  expect(href).toMatch(/^\/img\/[A-Za-z0-9_-]{21}\/[A-Za-z0-9_-]{10}\.(png|jpg)$/);
  expect(href).not.toContain(id); // the folder is random, not the map id
  expect(href).toMatch(/\.png$/); // the pixel has transparency, so it stays PNG

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('image.topic-image')).toHaveAttribute('href', href);

  const fetched = await page.request.get(href);
  expect(fetched.status()).toBe(200);
  expect(fetched.headers()['content-type']).toBe('image/png');

  await page.goto(`/m/${id}`);
  await expect(page.locator('image.topic-image')).toBeVisible();

  await page.goto(`/e/${id}`);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'SVG' }).click();
  const stream = (await (await download).createReadStream())!;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const svg = Buffer.concat(chunks).toString('utf-8');
  expect(svg).toContain('data:image/png;base64,');

  await page.goto('/');
  const row = page.locator('li').filter({ has: page.locator(`a[href="/e/${id}"]`) });
  await row.getByRole('button', { name: 'Delete…' }).click();
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(row).toHaveCount(0); // the delete request has finished and the list refreshed

  const afterDelete = await page.request.get(href);
  expect(afterDelete.status()).toBe(404);
});

test('dragging the corner of a topic’s image resizes it; the size is undone, saved, kept after a reload and shown in the view', async ({ page }) => {
  const id = await openNewMap(page);
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_2x2 });
  const image = page.locator('image.topic-image');
  await expect(image).toHaveAttribute('width', '200');
  await expect(image).toHaveAttribute('height', '200');

  // The handle sits on the image's bottom-right corner.
  const handle = page.locator('.image-handle');
  await expect(handle).toBeVisible();
  const shown = (await image.boundingBox())!;
  const grip = (await handle.boundingBox())!;
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  expect(Math.abs(x - (shown.x + shown.width))).toBeLessThan(1.5);
  expect(Math.abs(y - (shown.y + shown.height))).toBeLessThan(1.5);

  // 60 map px along the diagonal: 200 → 260. The outline says the size before the button is let go.
  const zoom = shown.width / 200;
  const outline = page.locator('.size-box');
  await expect(outline).toBeHidden();
  await page.mouse.move(x, y);
  await page.mouse.down();
  // In two long steps: each leaves the small handle far behind, so the drag only works if the handle
  // has taken the pointer.
  await page.mouse.move(x + 60 * zoom, y + 60 * zoom, { steps: 2 });
  await expect(outline).toHaveText('260 × 260');
  await expect(image).toHaveAttribute('width', '200');
  await page.mouse.up();
  await expect(outline).toBeHidden();
  await expect(image).toHaveAttribute('width', '260');
  await expect(image).toHaveAttribute('height', '260');
  await expect(page.locator('.details .image-size')).toContainText('260 × 260 px');
  // The handle went with the corner.
  const resized = (await image.boundingBox())!;
  const moved = (await handle.boundingBox())!;
  expect(Math.abs(moved.x + moved.width / 2 - (resized.x + resized.width))).toBeLessThan(1.5);
  expect(Math.abs(moved.y + moved.height / 2 - (resized.y + resized.height))).toBeLessThan(1.5);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(image).toHaveAttribute('width', '200');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(image).toHaveAttribute('width', '260');

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('image.topic-image')).toHaveAttribute('width', '260');
  await page.goto(`/m/${id}`);
  await expect(page.locator('image.topic-image')).toHaveAttribute('width', '260');
  await expect(page.locator('.image-handle')).toHaveCount(0);
});

test('a resized picture keeps its own proportions, read from the picture itself and not from the size it was shown at', async ({ page }) => {
  await openNewMap(page);
  // 1000×328: at 200 wide it is 65.6 high, which whole pixels make 66. Going by 200×66, an image over 500
  // wide would come out at least a pixel too high, and the frame would cut that much off the picture's sides.
  const strip = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="328"><rect width="1000" height="328" fill="#fff"/>'
    + '<rect x="4" y="4" width="992" height="320" fill="none" stroke="#000" stroke-width="8"/></svg>';
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'strip.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(strip) });
  const image = page.locator('image.topic-image');
  await expect(image).toHaveAttribute('width', '200');
  await expect(image).toHaveAttribute('height', '66');
  // Once nothing is loading any more, the editor has the picture and knows its size.
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.waitForLoadState('networkidle');

  const grip = (await page.locator('.image-handle').boundingBox())!;
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  const dx = page.viewportSize()!.width - 30 - x;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dx * 0.328, { steps: 3 });
  await page.mouse.up();
  await expect(image).not.toHaveAttribute('width', '200');
  const [w, h] = [Number(await image.getAttribute('width')), Number(await image.getAttribute('height'))];
  expect(w).toBeGreaterThan(520);
  expect(h).toBe(Math.round(0.328 * w));
  expect(h).not.toBe(Math.round((66 / 200) * w));
});

test('the image’s handle is part of the canvas: moved under the toolbar, it is covered by it and takes none of its clicks', async ({ page }) => {
  await openNewMap(page);
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_2x2 });
  const handle = page.locator('.image-handle');
  await expect(handle).toBeVisible();
  const bar = (await page.getByRole('toolbar', { name: 'Map tools' }).boundingBox())!;
  const grip = (await handle.boundingBox())!;
  // A spot on the toolbar's own background, between its buttons and its edge.
  const [toX, toY] = [bar.x + 3, bar.y + bar.height / 2];
  // The wheel moves the canvas, and the handle with it.
  await page.mouse.move(bar.x + 200, bar.y - 150);
  await page.mouse.wheel(grip.x + grip.width / 2 - toX, grip.y + grip.height / 2 - toY);
  await expect.poll(async () => {
    const now = (await handle.boundingBox())!;
    return Math.hypot(now.x + now.width / 2 - toX, now.y + now.height / 2 - toY);
  }).toBeLessThan(2);
  const onTop = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.toolbar, .image-handle')?.className ?? null, [toX, toY]);
  expect(onTop).toContain('toolbar');
});

test('undo and redo leave the view where it is; undoing an added topic selects the topic it was added from, not the central one', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  for (const text of ['Alpha branch', 'Alpha one, a longer topic', 'Alpha one one, longer still', 'Deep topic at the end']) {
    await page.keyboard.press('Tab');
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  }
  // Zoomed in on the end of the branch: the central topic is far out of the view.
  for (let i = 0; i < 4; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await settled(page);
  const topic = (text: string) => page.locator('g.topic', { has: page.locator('text', { hasText: text }) });
  const view = () => page.locator('g.world').getAttribute('transform');
  await expect(topic('Deep topic')).toHaveClass(/selected/);
  const central = (await page.locator('g.topic').first().locator('rect.hit').boundingBox())!;
  expect(central.x + central.width).toBeLessThan(0);

  // Add a topic beside the deep one, then undo: nothing moves, and the deep topic is the selected one again.
  await page.keyboard.press('Enter');
  await page.keyboard.type('New');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await settled(page);
  const seen = await view();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('g.topic')).toHaveCount(5);
  await expect(topic('Deep topic')).toHaveClass(/selected/);
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await settled(page);
  expect(await view()).toBe(seen);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await settled(page);
  expect(await view()).toBe(seen);
  // The toolbar's Undo is the same.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('g.topic')).toHaveCount(5);
  await settled(page);
  expect(await view()).toBe(seen);

  // Enter again adds beside the deep topic again: its parent is one step to the left.
  await page.keyboard.press('Enter');
  await page.keyboard.type('Again');
  await page.keyboard.press('Enter');
  await expect(topic('Again')).toHaveClass(/selected/);
  await page.keyboard.press('ArrowLeft');
  await expect(topic('Alpha one one')).toHaveClass(/selected/);

  // A change to the selected topic, then a look somewhere else (the wheel moves the canvas until the topic
  // is out of the view), then undo and redo: the view stays there, and does not go back to the topic.
  await page.getByRole('button', { name: 'Key', exact: true }).click();
  await settled(page);
  const stage = (await page.locator('.canvas').boundingBox())!;
  await page.mouse.move(stage.x + 300, stage.y + 200);
  await page.mouse.wheel(-1500, 0);
  await expect.poll(async () => (await topic('Alpha one one').locator('rect.hit').boundingBox())!.x).toBeGreaterThan(stage.x + stage.width);
  const elsewhere = await view();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByRole('button', { name: 'Normal', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await settled(page);
  expect(await view()).toBe(elsewhere);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByRole('button', { name: 'Key', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await settled(page);
  expect(await view()).toBe(elsewhere);
  // The next key that moves the selection brings it into view again.
  await page.keyboard.press('ArrowLeft');
  await expect(topic('Alpha one, a longer')).toHaveClass(/selected/);
  await expect.poll(view).not.toBe(elsewhere);

  // A paste far higher than the window, then undo: everything in the view is taken away, so the topic
  // pasted under, selected again, is brought into view. The canvas is not left empty.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  // "Alpha one one" has two topics under it now ("Deep topic" above "Again"): go up if the lower one was reached.
  if (!(await topic('Deep topic').getAttribute('class'))!.includes('selected')) await page.keyboard.press('ArrowUp');
  await expect(topic('Deep topic')).toHaveClass(/selected/);
  await page.evaluate((text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: data }); // Firefox's constructor ignores it
    window.dispatchEvent(paste);
  }, Array.from({ length: 40 }, (_, i) => `- Pasted line ${i + 1}`).join('\n'));
  await expect(page.locator('g.topic')).toHaveCount(46);
  await settled(page);
  await expect(topic('Deep topic')).not.toBeInViewport();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await expect(topic('Deep topic')).toHaveClass(/selected/);
  await expect(topic('Deep topic').locator('rect.hit')).toBeInViewport({ ratio: 1 });
});

test('⌘/Ctrl C, X and V with the browser’s own clipboard: a topic is copied with its branch and its note, cut, and pasted elsewhere; kept after a reload', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('One');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Beta');
  await page.keyboard.press('Enter');
  const topic = (text: string) => page.locator('g.topic', { has: page.locator('text', { hasText: text }) });
  const note = page.locator('textarea[aria-label="Note"]');
  await topic('Alpha').click();
  await note.fill('A note');
  await topic('Beta').click();
  await expect(page.locator('g.topic')).toHaveCount(4);

  // Copy Alpha (with One), paste it under Beta.
  await topic('Alpha').click();
  await page.keyboard.press('ControlOrMeta+c');
  await expect(page.locator('g.topic')).toHaveCount(4);
  await topic('Beta').click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await expect(topic('Alpha')).toHaveCount(2);
  await expect(topic('One')).toHaveCount(2);
  // The pasted topic is the selected one, and it has the note, which the text on the clipboard does not carry.
  await expect(topic('Alpha').nth(1)).toHaveClass(/selected/);
  await expect(note).toHaveValue('A note');
  await expect(page.locator('.banner')).toHaveCount(0);

  // Cut the first Alpha: it goes with its branch, and one undo brings it back.
  await topic('Alpha').first().click();
  await page.keyboard.press('ControlOrMeta+x');
  await expect(page.locator('g.topic')).toHaveCount(4);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('g.topic')).toHaveCount(4);
  // Paste it under the pasted One: three levels below Beta now. Reached with the arrow keys, which bring
  // a topic into view; a click could land on the Details panel, which the longer branch runs under.
  await topic('Beta').click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(topic('One')).toHaveClass(/selected/);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(6);
  await expect(topic('Alpha').nth(1)).toHaveClass(/selected/);
  await expect(note).toHaveValue('A note');

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(6);
  await topic('Beta').click();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  await expect(topic('Alpha').nth(1)).toHaveClass(/selected/);
  await expect(note).toHaveValue('A note');
});

test('text selected on the page is copied as text, and in the note ⌘/Ctrl X cuts the note’s text: neither touches the topics', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(2);
  const note = page.locator('textarea[aria-label="Note"]');
  // The title in the Details panel, selected with a triple click, then copied and pasted into the note.
  await page.locator('.details .topic-title').click({ clickCount: 3 });
  await page.keyboard.press('ControlOrMeta+c');
  await note.click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(note).toHaveValue(/^Alpha\s*$/);
  await expect(page.locator('g.topic')).toHaveCount(2);
  // In the note the keys are the field's.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+x');
  await expect(note).toHaveValue('');
  await expect(page.locator('g.topic')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(note).toHaveValue(/^Alpha\s*$/);

  // A click on a topic ends a selection of text on the page, as a click anywhere else does: the keys are
  // the topic's again, and what was selected before is not copied in its place.
  await page.locator('.details .topic-title').click({ clickCount: 3 });
  expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe('Alpha');
  await page.locator('g.topic').nth(1).click();
  expect(await page.evaluate(() => window.getSelection()?.toString().trim() ?? '')).toBe('');
  await page.keyboard.press('ControlOrMeta+c');
  await page.locator('g.topic').first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(3);
});

test('a press on a topic’s bar leaves the note its caret; the same word copied as text after a topic was copied is pasted as text, without the topic’s note', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  const note = page.locator('textarea[aria-label="Note"]');
  await note.click();
  await page.keyboard.type('abc');
  // The bar on the topic's side is part of the canvas, and a press on it leaves the keyboard in the note.
  // Typing goes on there (in Safari's engine the note once kept the focus and lost its caret).
  const grip = (await page.locator('.wrap-handle').boundingBox())!;
  await page.mouse.click(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await expect(note).toBeFocused();
  await page.keyboard.type('d');
  await expect(note).toHaveValue('abcd');

  // Copy the topic, then the word "Alpha" from the Details panel as text, and paste: a topic with that
  // text and nothing else, not the copied topic with its note.
  await page.locator('g.topic').nth(1).click();
  await page.keyboard.press('ControlOrMeta+c');
  await page.locator('.details .topic-title').click({ clickCount: 3 });
  await page.keyboard.press('ControlOrMeta+c');
  await page.locator('g.topic').first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.locator('g.topic').nth(2)).toHaveClass(/selected/);
  await expect(note).toHaveValue('');

  // With the keyboard on a button of the panel, a copy leaves it there, and the paste brings the topic whole.
  await page.locator('g.topic').nth(1).click();
  const automatic = page.getByRole('button', { name: 'Automatic' });
  await automatic.focus();
  await page.keyboard.press('ControlOrMeta+c');
  await expect(automatic).toBeFocused();
  await page.locator('g.topic').first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(4);
  await expect(note).toHaveValue('abcd');

  // ⌘C with nothing to copy (only a caret, in the empty note of another topic) leaves the clipboard as it
  // was: the topic copied before is still pasted whole.
  await page.locator('g.topic').nth(1).click();
  await page.keyboard.press('ControlOrMeta+c');
  await page.locator('g.topic').nth(2).click();
  await expect(note).toHaveValue('');
  await note.click();
  await page.keyboard.press('ControlOrMeta+c');
  await page.locator('g.topic').first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('g.topic')).toHaveCount(5);
  await expect(note).toHaveValue('abcd');
});

test('a topic copied in one map and pasted into another map, in another tab, keeps its note; its image stays behind and a notice says so', async ({ page, context }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Figure');
  await page.keyboard.press('Enter');
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_2x2 });
  await expect(page.locator('image.topic-image')).toHaveCount(1);
  await page.locator('textarea[aria-label="Note"]').fill('Kept');
  await page.locator('g.topic').first().click();
  await page.locator('g.topic').nth(1).click();
  await page.keyboard.press('ControlOrMeta+c');
  // In the same map the copy has its image.
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('image.topic-image')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('image.topic-image')).toHaveCount(1);

  const other = await context.newPage();
  await other.goto('/');
  await other.getByRole('button', { name: 'New map' }).click();
  await other.waitForURL(/\/e\/[A-Za-z0-9_-]{21}$/);
  await expect(other.locator('g.topic')).toHaveCount(1);
  await other.locator('g.topic').click();
  await other.keyboard.press('ControlOrMeta+v');
  await expect(other.locator('g.topic')).toHaveCount(2);
  await expect(other.locator('image.topic-image')).toHaveCount(0);
  await expect(other.locator('.banner')).toContainText('1 image was not pasted');
  await expect(other.locator('textarea[aria-label="Note"]')).toHaveValue('Kept');
  await expect(other.locator('g.topic').nth(1)).toContainText('Figure');
});

const LONG_TEXT = 'Per-base diploid labels are built from the two haplotype assemblies, then checked against the short reads of the same sample, so every label has two kinds of evidence behind it.';

/** The zoom of the canvas, read from the drawing. */
async function zoomOf(page: import('@playwright/test').Page): Promise<number> {
  const t = await page.locator('g.world').getAttribute('transform');
  return Number(/scale\(([\d.]+)\)/.exec(t ?? '')![1]);
}
/** Where a topic is on the map, in map units (its hit area is 4 wider on every side). */
async function onMap(topic: import('@playwright/test').Locator): Promise<{ left: number; right: number }> {
  const hit = topic.locator('rect.hit');
  const [x, w] = [Number(await hit.getAttribute('x')), Number(await hit.getAttribute('width'))];
  return { left: x + 4, right: x + w - 4 };
}

test('dragging the bar on a topic’s side sets where its text wraps; the width is undone, saved, kept after a reload and shown in the view', async ({ page }) => {
  const id = await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Method');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  const topic = page.locator('g.topic').nth(2);
  await expect(topic).toHaveClass(/selected/);
  await settled(page);
  const lines = topic.locator('text');
  const before = await lines.count();
  expect(before).toBeGreaterThanOrEqual(5);
  await expect(page.locator('.details .text-width')).toContainText('Automatic: the text wraps at 250 px.');

  // The bar sits at the topic's right edge, at the middle of its text.
  const handle = page.locator('.wrap-handle');
  await expect(handle).toBeVisible();
  const zoom = await zoomOf(page);
  const shown = (await topic.locator('rect.hit').boundingBox())!;
  const grip = (await handle.boundingBox())!;
  expect(grip.width).toBe(16);
  // Its area reaches 12 px into the topic and 4 px out of it.
  expect(Math.abs(grip.x + 12 - (shown.x + shown.width - 4 * zoom))).toBeLessThan(1.5);
  expect(Math.abs(grip.y + grip.height / 2 - (shown.y + shown.height / 2))).toBeLessThan(1.5);

  // 250 map px outwards. The outline says the width before the button is let go.
  const { left, right } = await onMap(topic);
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  const outline = page.locator('.size-box');
  await expect(outline).toBeHidden();
  await page.mouse.move(x, y);
  await page.mouse.down();
  // In two long steps: each leaves the small bar far behind, so the drag only works if the bar has taken the pointer.
  await page.mouse.move(x + 250 * zoom, y + 30, { steps: 2 });
  await expect(outline).toHaveText(/^\d+ px$/);
  const wrap = Number((await outline.textContent())!.replace(' px', ''));
  // The topic's width and 250 more, less the 2 × 5 px beside the text.
  expect(Math.abs(wrap - (right - left + 250 - 10))).toBeLessThanOrEqual(1);
  expect(await lines.count()).toBe(before);
  await page.mouse.up();
  await expect(outline).toBeHidden();
  await expect.poll(() => lines.count()).toBeLessThan(before);
  const after = await lines.count();
  await expect(page.locator('.details .text-width')).toContainText(`The text wraps at ${wrap} px.`);
  // The topic is as narrow as its text: no wider than asked, and the bar is on its new edge.
  const now = await onMap(topic);
  expect(now.right - now.left).toBeGreaterThan(right - left);
  expect(now.right - now.left).toBeLessThanOrEqual(wrap + 10);
  const moved = (await handle.boundingBox())!;
  const wide = (await topic.locator('rect.hit').boundingBox())!;
  expect(Math.abs(moved.x + 12 - (wide.x + wide.width - 4 * (await zoomOf(page))))).toBeLessThan(1.5);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines).toHaveCount(before);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(lines).toHaveCount(after);

  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic').nth(2).locator('text')).toHaveCount(after);
  await page.goto(`/m/${id}`);
  await expect(page.locator('g.topic').nth(2).locator('text')).toHaveCount(after);
  await expect(page.locator('.wrap-handle')).toHaveCount(0);
});

test('on the left of the map a topic’s text grows to the left: the bar is on its left edge, and its right edge stays', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  // Three main branches, the first and the last with a long text under them: the last one goes to the left.
  await page.keyboard.press('Tab');
  await page.keyboard.type('A');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await page.keyboard.type('B');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('C');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  const topic = page.locator('g.topic.selected');
  await expect(topic).toHaveCount(1);
  await settled(page);
  const root = await onMap(page.locator('g.topic').first());
  const before = await onMap(topic);
  expect(before.right).toBeLessThan(root.left);
  const lines = await topic.locator('text').count();

  const handle = page.locator('.wrap-handle');
  await expect(handle).toHaveClass(/left/);
  const zoom = await zoomOf(page);
  // The topic is near the canvas's left edge. The wheel moves the map to the right first, so that the
  // whole drag stays inside the page (a scripted pointer outside the page is not followed by every browser).
  const world = await page.locator('g.world').getAttribute('transform');
  await page.mouse.move(400, 300);
  await page.mouse.wheel(-320, 0);
  await expect(page.locator('g.world')).not.toHaveAttribute('transform', world!);
  const shown = (await topic.locator('rect.hit').boundingBox())!;
  expect(shown.x).toBeGreaterThan(200 * zoom + 40);
  const grip = (await handle.boundingBox())!;
  // On this side its area reaches 4 px out of the topic and 12 px into it.
  expect(Math.abs(grip.x + 4 - (shown.x + 4 * zoom))).toBeLessThan(1.5);
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 200 * zoom, y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => topic.locator('text').count()).toBeLessThan(lines);
  await settled(page);
  const after = await onMap(topic);
  expect(after.right).toBeCloseTo(before.right, 3);
  expect(after.left).toBeLessThan(before.left);
});

test('the bar and the fold button of a topic sit side by side: the button still folds, and the bar still drags', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('A main branch with enough words to wrap when it is made narrower');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Child');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  const branch = page.locator('g.topic').nth(1);
  await expect(branch).toHaveClass(/selected/);
  await settled(page);
  const fold = branch.locator('[data-fold]');
  const button = (await fold.boundingBox())!;
  const [fx, fy] = [button.x + button.width / 2, button.y + button.height / 2];
  // The middle of the fold button belongs to the button, not to the bar beside it.
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.wrap-handle') !== null, [fx, fy])).toBe(false);
  await page.mouse.click(fx, fy);
  await expect(page.locator('g.topic')).toHaveCount(2);
  await page.mouse.click(fx, fy);
  await expect(page.locator('g.topic')).toHaveCount(3);

  const lines = await branch.locator('text').count();
  const grip = (await page.locator('.wrap-handle').boundingBox())!;
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 110 * (await zoomOf(page)), y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => branch.locator('text').count()).toBeGreaterThan(lines);
  await expect(page.locator('g.topic')).toHaveCount(3);
  // The bar shows up to 2 px beyond the topic's edge, where the fold button's area has begun: a press on
  // that part of the bar drags, and folds nothing.
  await settled(page);
  const narrow = await branch.locator('text').count();
  const now = (await page.locator('.wrap-handle').boundingBox())!;
  const [bx, by] = [now.x + 12 + 1, now.y + now.height / 2];
  expect(await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.className, [bx, by])).toContain('wrap-handle');
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx + 110 * (await zoomOf(page)), by, { steps: 4 });
  await expect(page.locator('.size-box')).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => branch.locator('text').count()).toBeLessThan(narrow);
  await expect(page.locator('g.topic')).toHaveCount(3);
});

test('Wider, Narrower and Automatic step the width of a topic’s text, with the mouse and from the keyboard', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  const topic = page.locator('g.topic').nth(1);
  await settled(page);
  const lines = topic.locator('text');
  const auto = await lines.count();
  const hint = page.locator('.details .text-width');
  await expect(hint).toContainText('Automatic: the text wraps at 230 px.');
  await page.getByRole('button', { name: 'Wider' }).click();
  await expect(hint).toContainText('The text wraps at 290 px.');
  await page.getByRole('button', { name: 'Wider' }).click();
  await expect(hint).toContainText('The text wraps at 360 px.');
  expect(await lines.count()).toBeLessThan(auto);
  await page.getByRole('button', { name: 'Narrower' }).click();
  await expect(hint).toContainText('The text wraps at 290 px.');
  await page.getByRole('button', { name: 'Automatic' }).click();
  await expect(hint).toContainText('Automatic: the text wraps at 230 px.');
  await expect(lines).toHaveCount(auto);
  // The buttons take no focus: the keyboard still works on the map.
  await page.getByRole('button', { name: 'Wider' }).click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(hint).toContainText('Automatic: the text wraps at 230 px.');

  // From the keyboard: the button keeps the focus, so Enter is its press each time and adds no topic.
  await page.getByRole('button', { name: 'Wider' }).focus();
  await page.keyboard.press('Enter');
  await expect(hint).toContainText('The text wraps at 290 px.');
  await page.keyboard.press('Enter');
  await expect(hint).toContainText('The text wraps at 360 px.');
  await expect(page.locator('g.topic')).toHaveCount(2);
  await expect(page.locator('textarea.inline-editor')).toHaveCount(0);
  // Undo is the map's also with the keyboard on the button.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(hint).toContainText('The text wraps at 290 px.');
  // Pressed until there is no wider: the button goes off, keeps the focus, and Enter still adds no topic.
  const wider = page.getByRole('button', { name: 'Wider' });
  for (let i = 0; i < 12; i++) await page.keyboard.press('Enter');
  await expect(wider).toBeDisabled();
  await expect(wider).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(2);
  await expect(page.locator('textarea.inline-editor')).toHaveCount(0);
  // Escape gives the keyboard back to the map: an arrow moves the selection again.
  await page.keyboard.press('Escape');
  await expect(wider).not.toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('g.topic').first()).toHaveClass(/selected/);
});

test('a step of the text width that would show nothing is not offered', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Word');
  await page.keyboard.press('Enter');
  await settled(page);
  // One word on one line: it can get neither wider nor narrower.
  await expect(page.getByRole('button', { name: 'Wider' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Narrower' })).toBeDisabled();
  await page.keyboard.press('F2');
  await page.keyboard.type('Two words');
  await page.keyboard.press('Enter');
  await settled(page);
  // Two words on one line: narrower puts them on two lines, in one press, and then there is no narrower.
  await expect(page.getByRole('button', { name: 'Wider' })).toBeDisabled();
  await page.getByRole('button', { name: 'Narrower' }).click();
  await expect(page.locator('g.topic').nth(1).locator('text')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Narrower' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Wider' })).toBeEnabled();
});

test('a double click near a topic’s edge opens its text, although the bar is under the pointer after the first press; a width set by hand stays', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Wider' }).click();
  const hint = page.locator('.details .text-width');
  await expect(hint).toContainText('The text wraps at 290 px.');
  await settled(page);
  const editor = page.locator('textarea.inline-editor');
  const topic = page.locator('g.topic').nth(1);
  for (const inside of [10, 6, 2]) {
    // Select the central topic first, so that the topic is not the selected one when the double click starts.
    await page.locator('g.topic').first().click();
    await expect(page.locator('g.topic').first()).toHaveClass(/selected/);
    const shown = (await topic.locator('rect.hit').boundingBox())!;
    const zoom = await zoomOf(page);
    await page.mouse.dblclick(shown.x + shown.width - 4 * zoom - inside, shown.y + shown.height / 2);
    await expect(editor, `${inside} px inside the edge`).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
  }
  // And on the bar of a topic that is selected already.
  await expect(topic).toHaveClass(/selected/);
  await page.locator('.wrap-handle').dblclick();
  await expect(editor).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hint).toContainText('The text wraps at 290 px.');
  // A second click that slips a few px, either way, is still the second click: the text opens and is not re-wrapped.
  const lines = await topic.locator('text').count();
  for (const slip of [-4, 4]) {
    await page.locator('g.topic').first().click();
    const shown = (await topic.locator('rect.hit').boundingBox())!;
    const [x, y] = [shown.x + shown.width - 4 * (await zoomOf(page)) - 6, shown.y + shown.height / 2];
    await page.mouse.click(x, y);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + slip, y + 1);
    await page.mouse.up();
    await expect(editor, `slipping ${slip} px`).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
  }
  await expect(hint).toContainText('The text wraps at 290 px.');
  expect(await topic.locator('text').count()).toBe(lines);
});

test('zoomed far out, where the bar is larger than the topic’s fold button, the button still folds and a double click still opens the text', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Idea');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Child');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  const branch = page.locator('g.topic').nth(1);
  await expect(branch).toHaveClass(/selected/);
  await settled(page);
  for (let i = 0; i < 12 && (await zoomOf(page)) > 0.3; i++) await page.getByRole('button', { name: 'Zoom out' }).click();
  const zoom = await zoomOf(page);
  expect(zoom).toBeLessThanOrEqual(0.3);
  // The bar's area is kept to a part of the small topic.
  const shown = (await branch.locator('rect.hit').boundingBox())!;
  const grip = (await page.locator('.wrap-handle').boundingBox())!;
  expect(grip.width).toBeLessThan(16);
  expect(grip.width - 4).toBeLessThanOrEqual((shown.width - 8 * zoom) / 4 + 0.5);
  const fold = (await branch.locator('[data-fold]').boundingBox())!;
  await page.mouse.click(fold.x + fold.width / 2, fold.y + fold.height / 2);
  await expect(page.locator('g.topic')).toHaveCount(2);
  await page.mouse.click(fold.x + fold.width / 2, fold.y + fold.height / 2);
  await expect(page.locator('g.topic')).toHaveCount(3);
  await page.mouse.dblclick(shown.x + shown.width / 2, shown.y + shown.height / 2);
  await expect(page.locator('textarea.inline-editor')).toBeVisible();
});

test('a topic with a long address is typed into a box of the topic’s width, not of the address’s', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  const address = `https://example.org/${'a-very-long-path/'.repeat(9)}`;
  await page.keyboard.insertText(`Read [the docs](${address}) first`);
  const box = page.locator('textarea.inline-editor');
  const typed = (await box.boundingBox())!;
  expect(typed.width).toBeLessThanOrEqual(320);
  const stage = (await page.locator('.canvas').boundingBox())!;
  expect(typed.x).toBeGreaterThanOrEqual(stage.x);
  expect(typed.x + typed.width).toBeLessThanOrEqual((await page.locator('.details').boundingBox())!.x);
  await page.keyboard.press('Enter');
  await settled(page);
  // Opened again, it is still that narrow.
  await page.keyboard.press('F2');
  expect((await box.boundingBox())!.width).toBeLessThanOrEqual(320);
});

test('a box wider than the canvas does not make the canvas jump back and forth while typing; zooming with a box open only zooms', async ({ page }) => {
  // Takes about 7 s. In WebKit it failed three times in full runs with "Tearing down context exceeded the test
  // timeout": every step here had passed, and closing the browser hung. Alone it passes every time.
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  for (let i = 0; i < 7; i++) await page.getByRole('button', { name: 'Wider' }).click();
  await settled(page);
  const tx = async () => Number(/translate\(([-\d.e]+)/.exec((await page.locator('g.world').getAttribute('transform'))!)![1]);
  await page.keyboard.press('F2');
  const box = page.locator('textarea.inline-editor');
  await expect(box).toBeVisible();
  await page.keyboard.press('End');
  // Key after key, with words of every length, so that lines grow and wrap: the canvas only ever moves
  // one way (to the left, as the box grows to the right), also when a word wraps and the box gets narrower.
  const more = ' so a supercalifragilistic word wraps, then a few short ones do, and an extraordinarily long-winded one again';
  let last = await tx();
  for (const key of more.repeat(2)) {
    await page.keyboard.type(key);
    const now = await tx();
    expect(now, `after "${key}"`).toBeLessThanOrEqual(last + 0.5);
    last = now;
  }
  expect((await box.boundingBox())!.width).toBeGreaterThan((await page.locator('.canvas').boundingBox())!.width - 300);
  await page.keyboard.press('Enter');
  await expect(box).toHaveCount(0);

  // Zooming at a point keeps that point of the map under the pointer, with a text box open as without.
  await page.getByRole('button', { name: 'Automatic' }).click();
  await page.getByRole('button', { name: 'Fit' }).click();
  await settled(page);
  await page.keyboard.press('F2');
  await expect(box).toBeVisible();
  const stage = (await page.locator('.canvas').boundingBox())!;
  const [px, py] = [stage.x + 60, stage.y + stage.height / 2];
  const view = async () => {
    const m = /translate\(([-\d.e]+) ([-\d.e]+)\) scale\(([\d.]+)\)/.exec((await page.locator('g.world').getAttribute('transform'))!)!;
    return { tx: Number(m[1]), ty: Number(m[2]), k: Number(m[3]) };
  };
  const before = await view();
  const under = [(px - stage.x - before.tx) / before.k, (py - stage.y - before.ty) / before.k];
  await page.mouse.move(px, py);
  await page.keyboard.down('ControlOrMeta');
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up('ControlOrMeta');
  await expect.poll(async () => (await view()).k).toBeGreaterThan(before.k * 1.5);
  await page.waitForTimeout(200);
  const after = await view();
  expect(Math.abs(after.tx + after.k * under[0] - (px - stage.x))).toBeLessThan(1.5);
  expect(Math.abs(after.ty + after.k * under[1] - (py - stage.y))).toBeLessThan(1.5);
});

test('opened on a topic, the box wraps its text the way the topic does, also zoomed far out', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type(LONG_TEXT);
  await page.keyboard.press('Enter');
  await settled(page);
  const topic = page.locator('g.topic').nth(1);
  const box = page.locator('textarea.inline-editor');
  // The lines of the text itself: the box is never lower than its topic, so its own height says nothing.
  const boxLines = () => box.evaluate((ta) => {
    const cs = getComputedStyle(ta);
    const [height, minHeight] = [ta.style.height, ta.style.minHeight];
    ta.style.height = '0px';
    ta.style.minHeight = '0px';
    const text = ta.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    ta.style.height = height;
    ta.style.minHeight = minHeight;
    return Math.round(text / parseFloat(cs.lineHeight));
  });
  const compare = async (what: string) => {
    await settled(page);
    const lines = await topic.locator('text').count();
    await page.keyboard.press('F2');
    await expect(box).toBeVisible();
    expect(await boxLines(), what).toBe(lines);
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
  };
  await compare('automatic width');
  await page.getByRole('button', { name: 'Wider' }).click();
  await compare('a step wider');
  // Zoomed out, the topic is narrower on the screen than the least width of the box (140 px): the text
  // has the topic's room to wrap in, not the box's.
  await page.getByRole('button', { name: 'Automatic' }).click();
  for (const zoom of [0.5, 0.3]) {
    for (let i = 0; i < 12 && (await zoomOf(page)) > zoom; i++) await page.getByRole('button', { name: 'Zoom out' }).click();
    expect(await zoomOf(page)).toBeLessThanOrEqual(zoom);
    await compare(`zoomed out to ${zoom}`);
  }
});

test('a long text is typed into a box as wide as the topic will be, which wraps it the way the topic does and stays clear of the Details panel', async ({ page }) => {
  await openNewMap(page);
  await page.locator('g.topic').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Method');
  await page.keyboard.press('Enter');
  await settled(page);
  await page.keyboard.press('Tab');
  const box = page.locator('textarea.inline-editor');
  await expect(box).toBeVisible();
  const zoom = await zoomOf(page);
  const empty = (await box.boundingBox())!;
  expect(empty.width).toBe(140);
  await page.keyboard.type(LONG_TEXT);
  const typed = (await box.boundingBox())!;
  // A deeper topic wraps at 250 px: the box is about that wide, with the 2 × 5 px beside the text.
  expect(typed.width).toBeGreaterThan(200 * zoom);
  expect(typed.width).toBeLessThanOrEqual(260 * zoom + 6);
  const panel = (await page.locator('.details').boundingBox())!;
  expect(typed.x + typed.width).toBeLessThanOrEqual(panel.x);
  // The lines the box shows: its height without the padding, in line heights.
  const shownLines = await box.evaluate((ta) => {
    const cs = getComputedStyle(ta);
    return Math.round((ta.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / parseFloat(cs.lineHeight));
  });
  await page.keyboard.press('Enter');
  await expect(box).toHaveCount(0);
  await settled(page);
  await expect(page.locator('g.topic').nth(2).locator('text')).toHaveCount(shownLines);
});

test('an SVG image is drawn into a PNG, in the browser, and any script it carries never runs', async ({ page }) => {
  await openNewMap(page);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/><script>document.title=\'pwned\'</script></svg>';
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'icon.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });

  const image = page.locator('image.topic-image');
  await expect(image).toHaveCount(1);
  const href = (await image.getAttribute('href'))!;
  expect(href).toMatch(/\.png$/); // SVG goes in; only a PNG comes out and is stored

  expect(await page.title()).not.toBe('pwned'); // drawn through an <img>, so the <script> inside never ran
});

test('the Excalidraw export downloads a scene with the topics, their text and the image file', async ({ page }) => {
  await openNewMap(page);
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_2x2 });
  await expect(page.locator('image.topic-image')).toHaveCount(1);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Alpha');
  await page.keyboard.press('Enter');
  await expect(page.locator('g.topic')).toHaveCount(2);

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Excalidraw' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.excalidraw$/);
  const chunks: Buffer[] = [];
  for await (const chunk of (await file.createReadStream())!) chunks.push(chunk as Buffer);
  const scene = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

  expect(scene.type).toBe('excalidraw');
  const texts = scene.elements.filter((e: { type: string }) => e.type === 'text').map((e: { text: string }) => e.text);
  expect(texts).toContain('Alpha');
  expect(scene.elements.some((e: { type: string; fontFamily?: number }) => e.type === 'text' && e.fontFamily !== 5)).toBe(false);
  const image = scene.elements.find((e: { type: string }) => e.type === 'image');
  expect(scene.files[image.fileId].dataURL).toMatch(/^data:image\/png;base64,/);
  // Measured with the real Excalifont in a real browser: the text has a real width.
  expect(scene.elements.find((e: { text?: string }) => e.text === 'Alpha').width).toBeGreaterThan(20);
});

test('in dark mode a topic image keeps its colours while the drawing is inverted', async ({ page }) => {
  await openNewMap(page);
  // Saturated stripes: the colours a counter-filter can't bring back.
  const COLS = ['#e03131', '#2f9e44', '#1971c2', '#fcc419', '#c2255c', '#15aabf'];
  const png = await page.evaluate((cols) => {
    const c = document.createElement('canvas'); c.width = cols.length * 40; c.height = 40;
    const g = c.getContext('2d')!; cols.forEach((col, i) => { g.fillStyle = col; g.fillRect(i * 40, 0, 40, 40); });
    return c.toDataURL('image/png').split(',')[1];
  }, COLS);
  await page.locator('input[aria-label="Image file"]').setInputFiles({ name: 'stripes.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  const image = page.locator('image.topic-image');
  await expect(image).toHaveCount(1);
  await page.getByRole('button', { name: 'Fit' }).click();

  const sample = async () => {
    const box = (await image.boundingBox())!;
    const shot = (await page.screenshot()).toString('base64');
    return page.evaluate(async ({ shot, box, n }) => {
      const img = new Image(); img.src = `data:image/png;base64,${shot}`; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
      const k = img.width / innerWidth;
      return Array.from({ length: n }, (_, i) => [...g.getImageData(Math.round((box.x + box.width * (i + 0.5) / n) * k), Math.round((box.y + box.height / 2) * k), 1, 1).data].slice(0, 3));
    }, { shot, box, n: COLS.length });
  };
  // The look is set on <html> directly: this test is about the dark-mode layers, not about which setting picks dark
  // (the site setting is shared by every test on this server, and changing it is tested in prod.spec.ts).
  const look = (theme: 'light' | 'dark') => page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
  await look('light');
  const light = await sample();
  // The samples are the source stripes themselves, not just "unaffected by the filter": catches a
  // regression where the photo layer draws the right pixels but at the wrong place or scale.
  for (let i = 0; i < COLS.length; i++) {
    const rgb = hexToRgb(COLS[i]);
    for (let ch = 0; ch < 3; ch++) expect(Math.abs(light[i][ch] - rgb[ch])).toBeLessThanOrEqual(20);
  }
  await look('dark');
  await expect.poll(() => page.locator('.canvas > svg[role="img"]').evaluate((s) => getComputedStyle(s).filter)).toContain('invert');
  const dark = await sample();
  for (let i = 0; i < COLS.length; i++) {
    for (let ch = 0; ch < 3; ch++) expect(Math.abs(dark[i][ch] - light[i][ch])).toBeLessThanOrEqual(3);
  }

  // Pan and zoom, then check the photo and its (filtered) frame are still aligned: the frame's
  // sketchy stroke has a little width, so a few pixels of slack.
  await page.mouse.move(20, 20); // the right button moves the canvas from anywhere
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(150, 130, { steps: 5 });
  await page.mouse.up({ button: 'right' });
  await page.getByRole('button', { name: 'Zoom in' }).click();

  const imageBox = (await image.boundingBox())!;
  const frameBox = (await page.locator('svg.frames g.topic-frame').boundingBox())!;
  expect(imageBox.x).toBeGreaterThanOrEqual(frameBox.x - 3);
  expect(imageBox.y).toBeGreaterThanOrEqual(frameBox.y - 3);
  expect(imageBox.x + imageBox.width).toBeLessThanOrEqual(frameBox.x + frameBox.width + 3);
  expect(imageBox.y + imageBox.height).toBeLessThanOrEqual(frameBox.y + frameBox.height + 3);
});

test('?theme= forces the embed light or dark, whatever the system says; without it the site is light, not the system', async ({ page }) => {
  // Nothing on this server changes the site setting (prod.spec.ts tests the picker on its own server), so it is the default.
  const id = await openNewMap(page);
  const filter = () => page.locator('.canvas > svg[role="img"]').evaluate((s) => getComputedStyle(s).filter);
  const paper = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  // Set server-side (the Worker rewrites the served HTML), so there's no flash of another theme.
  expect(await (await page.request.get(`/m/${id}?theme=dark`)).text()).toContain('data-theme="dark"');

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`/m/${id}?theme=dark`);
  await expect(page.locator('g.topic')).toHaveCount(1);
  expect(await filter()).toContain('invert');
  expect(await paper()).toBe('rgb(21, 21, 23)');

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`/m/${id}?theme=light`);
  await expect(page.locator('g.topic')).toHaveCount(1);
  expect(await filter()).toBe('none');
  expect(await paper()).toBe('rgb(251, 250, 246)');

  await page.goto(`/m/${id}`); // no override, dark system: still light, the site's default
  await expect(page.locator('g.topic')).toHaveCount(1);
  expect(await filter()).toBe('none');
  expect(await paper()).toBe('rgb(251, 250, 246)');
  await page.goto(`/e/${id}`);
  await expect(page.locator('g.topic')).toHaveCount(1);
  expect(await filter()).toBe('none');
});

test('a Google session (no owner key) lists, creates, saves and deletes maps, and signing out ends it', async ({ page, context, baseURL, browserName }) => {
  // Signed out, the page offers Google, and that link really leads to Google with this site's client id.
  await page.goto('/');
  const link = page.getByRole('link', { name: 'Sign in with Google' });
  await expect(link).toHaveAttribute('href', '/auth/google?next=%2F');
  const toGoogle = await page.request.get('/auth/google?next=%2F', { maxRedirects: 0 });
  expect(toGoogle.status()).toBe(302);
  const target = new URL(toGoogle.headers()['location']);
  expect([target.origin, target.searchParams.get('client_id'), target.searchParams.get('redirect_uri')]).toEqual([
    'https://accounts.google.com', 'e2e-client.apps.googleusercontent.com', `${baseURL}/auth/google/callback`,
  ]);

  // Google itself can't be part of a test, so the session it would end in is made here, the way the Worker
  // makes it: sealed with the test server's owner key, for the one account on that server's list.
  const session = await seal({ sub: 'e2e-account', email: 'owner@e2e.example', exp: Math.floor(Date.now() / 1000) + 3600 }, 'dev-owner-key', 'session');
  // Given by host and path, not by address: Chromium refuses to be handed a Secure cookie for an http address,
  // though like the others it then sends it to this local server.
  await context.addCookies([{ name: SESSION_COOKIE, value: session, domain: 'localhost', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' }]);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your maps' })).toBeVisible();
  await expect(page.locator('.account')).toHaveText('owner@e2e.example');
  expect(await page.evaluate(() => localStorage.getItem('sketchmap:owner-key'))).toBeNull();

  // Every write below carries the cookie and nothing else; the Worker accepts it only from this site's own pages.
  await page.getByRole('button', { name: 'New map' }).click();
  await page.waitForURL(/\/e\/[A-Za-z0-9_-]{21}$/);
  const id = page.url().split('/e/')[1];
  await expect(page.locator('g.topic')).toHaveCount(1);
  await page.keyboard.press('Tab');
  await page.keyboard.type('Signed in');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await expect(page.locator('g.topic')).toHaveCount(2);

  // The same request from another site's page is refused, cookie or not.
  const foreign = await page.request.post('/api/maps', { headers: { Origin: 'https://evil.example' }, data: {} });
  expect(foreign.status()).toBe(401);

  await page.goto('/');
  const row = page.locator('ul.maps li', { has: page.locator(`a[href="/e/${id}"]`) });
  await row.getByRole('button', { name: 'Delete…' }).click();
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator(`a[href="/e/${id}"]`)).toHaveCount(0);

  // Signing out answers with a Secure cookie that clears the session. WebKit takes no Secure cookie over the
  // plain http of this local test server (it does over https, where the site really runs), so there the
  // cookie is removed by hand and only what follows is checked.
  if (browserName === 'webkit') {
    await context.clearCookies();
    await page.reload();
  } else {
    await page.getByRole('button', { name: 'Sign out' }).click();
  }
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await page.goto(`/e/${id}`);
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute('href', `/auth/google?next=%2Fe%2F${id}`);
});

test('an AI app changes a map that is open: coming back to the tab shows it, undo takes it back, and the next edit saves', async ({ page, request }) => {
  const id = await openNewMap(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('By hand');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 10_000 });
  await settled(page);
  const view = await page.locator('g.world').getAttribute('transform');

  const outline = await callTool(request, 'read_map', { map_id: id });
  const target = /\[#([\w-]+)\] By hand/.exec(outline)![1];
  await callTool(request, 'add_topics', { map_id: id, target_id: target, outline: '- From the AI\n  > with a note' });
  await expect(page.locator('g.topic')).toHaveCount(2);
  // A page of a test browser never loses the window's focus, so the event is sent by hand.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect(page.getByText('changed outside this tab')).toBeVisible();
  expect(await page.locator('g.world').getAttribute('transform')).toBe(view);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('g.topic')).toHaveCount(2);
  await expect.poll(() => callTool(request, 'read_map', { map_id: id })).not.toContain('From the AI');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('g.topic')).toHaveCount(3);
  await expect.poll(() => callTool(request, 'read_map', { map_id: id })).toContain('From the AI');
  await expect(page.getByTestId('save-status')).toHaveText('Saved');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
