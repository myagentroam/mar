import { expect, test, type Page } from '@playwright/test';
import { startUserManagementFixture } from './support/user-management-vite.js';

// @test-covers ee/web/src/composition/enterprise-management.ts
// @test-covers ee/web/src/view/settings/EnterpriseUserManagementPage.vue
// @test-covers ee/web/src/view/settings/OrganizationManagementPage.vue
// @test-covers packages/web-core/src/view/settings/ManagementDetailButton.vue

let fixture: Awaited<ReturnType<typeof startUserManagementFixture>>;
test.beforeAll(async () => {
  fixture = await startUserManagementFixture();
});
test.afterAll(async () => {
  await fixture?.close();
});

interface UserInput {
  username: string;
  email?: string;
  nickname?: string;
  role: string;
  organizationId: number;
}

for (const [view, name, title, desktopWidth, actionCount] of [
  ['users', 'example-user', 'User details', 320, 3],
  ['organizations', 'Example team', 'Organization details', 280, 3]
] as const) {
  test(`Management ${view} keeps row details and narrow actions reachable`, async ({
    page
  }, testInfo) => {
    const time = 1_700_000_000_000;
    const user = {
      id: 2,
      username: 'example-user',
      email: 'example@example.test',
      role: 'MEMBER',
      organizationId: 2,
      isAdmin: false,
      fixedAdmin: false,
      enabled: true,
      createdAt: time,
      updatedAt: time
    };
    await page.route('**/api/organizations', (route) =>
      route.fulfill({
        json: {
          organizations: [
            { id: 1, name: 'Root', parentOrganizationId: null, createdAt: time, updatedAt: time },
            {
              id: 2,
              name: 'Example team',
              parentOrganizationId: 1,
              createdAt: time,
              updatedAt: time
            }
          ]
        }
      })
    );
    await page.route('**/api/enterprise/users**', (route) =>
      route.fulfill({ json: { users: [user], page: 1, pageSize: 20, total: 1, hasMore: false } })
    );
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`${fixture.url}?locale=en-US&page=${view}`);
    const row = page.locator('.mar-ui-table').getByRole('row').filter({ hasText: name });
    const actionCell = row.getByRole('cell').last();
    const detail = page.getByRole('dialog', { name: title, exact: true });
    const actions = actionCell.getByRole('button');
    await expect(actions).toHaveCount(actionCount);
    const identity = row.getByRole('button', { name, exact: true });
    await expect(identity).toBeVisible();
    const cell = row.getByRole('cell').first();
    const background = await cell.evaluate((el) => getComputedStyle(el).backgroundColor);
    await identity.hover();
    await expect(cell).not.toHaveCSS('background-color', background);
    await expect(identity).toHaveCSS('text-decoration-line', 'none');
    const box = (await identity.boundingBox())!;
    await page.mouse.move(box.x + 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection()?.toString());
    expect(selected).toBeTruthy();
    expect(name).toContain(selected);
    await expect(detail).toBeHidden();
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    expect(await actionCell.evaluate((cell) => cell.scrollWidth <= cell.clientWidth)).toBe(true);
    await expect.poll(() => actionCell.evaluate((cell) => cell.clientWidth)).toBe(desktopWidth);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() => actionCell.evaluate((cell) => cell.clientWidth))
      .toBeLessThan(desktopWidth);
    const tops = await actions.evaluateAll((items) =>
      items.map((item) => item.getBoundingClientRect().top)
    );
    expect(new Set(tops).size).toBe(1);
    for (const action of await actions.all()) {
      await action.scrollIntoViewIfNeeded();
      await expect(action).toBeInViewport();
      expect(
        await action.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const cell = button.closest('td')!.getBoundingClientRect();
          return rect.left >= cell.left && rect.right <= cell.right;
        })
      ).toBe(true);
    }
    await identity.click();
    await expect(detail).toContainText(name);
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await identity.press('Enter');
    await expect(detail).toContainText(name);
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await expect(identity).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(identity).toBeFocused();
    await expect(identity).toHaveCSS('outline-style', 'solid');
    await identity.press('Space');
    await expect(detail).toContainText(name);
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await expect(identity).toBeFocused();
    await row.getByRole('cell').nth(1).click();
    await expect(detail).toContainText(name);
    const descriptions = detail.locator('.mar-ui-descriptions');
    async function expectDescriptionLayout(stacked: boolean) {
      const palette = await descriptions.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const colors = {
          label: color('--mar-ui-text-secondary'),
          value: color('--mar-ui-text-primary'),
          line: color('--mar-ui-border-subtle')
        };
        probe.remove();
        return colors;
      });
      await expect(descriptions).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(descriptions).toHaveCSS('border-block-start-width', '0px');
      const label = descriptions.locator('dt').first();
      const value = descriptions.locator('dd').first();
      await expect(label).toHaveCSS('color', palette.label);
      await expect(value).toHaveCSS('color', palette.value);
      await expect(label).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(value).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(label).toHaveCSS('border-inline-end-width', '0px');
      const rows = descriptions.locator('.mar-ui-descriptions__item');
      await expect(rows.first()).toHaveCSS('border-block-start-width', '0px');
      await expect(rows.nth(1)).toHaveCSS('border-block-start-width', '1px');
      await expect(rows.nth(1)).toHaveCSS('border-block-start-color', palette.line);
      const labelBox = (await label.boundingBox())!;
      const valueBox = (await value.boundingBox())!;
      if (stacked) {
        expect(valueBox.x).toBeCloseTo(labelBox.x, 1);
        expect(valueBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height);
      } else {
        expect(valueBox.x).toBeGreaterThan(labelBox.x + labelBox.width);
        expect(valueBox.y).toBeCloseTo(labelBox.y, 1);
      }
    }
    await expectDescriptionLayout(true);
    if (view === 'organizations') {
      await descriptions.screenshot({
        path: testInfo.outputPath('organization-details-mobile.png')
      });
    }

    await page.setViewportSize({ width: 1280, height: 844 });
    await expect.poll(() => actionCell.evaluate((cell) => cell.clientWidth)).toBe(desktopWidth);
    await expectDescriptionLayout(false);
    if (view === 'organizations') {
      await page.locator('html').evaluate((root) => root.setAttribute('data-theme', 'dark'));
      await expectDescriptionLayout(false);
      await descriptions.screenshot({
        path: testInfo.outputPath('organization-details-desktop.png')
      });
    }
  });
}

for (const action of ['Edit', 'Add child'] as const) {
  test(`Organization ${action} validates and saves on Enter without navigation`, async ({
    page
  }) => {
    const writes: unknown[] = [];
    const editing = action === 'Edit';
    await page.route('**/api/organizations**', async (route) => {
      const request = route.request();
      if (request.method() === 'GET') {
        return route.fulfill({
          json: { organizations: [{ id: 1, name: 'Root', parentOrganizationId: null }] }
        });
      }
      writes.push([request.method(), new URL(request.url()).pathname, request.postDataJSON()]);
      return route.fulfill({ json: {} });
    });
    await page.goto(`${fixture.url}?locale=en-US&page=organizations`);
    const open = page.getByRole('button', { name: action, exact: true });
    await expect(open).toBeVisible();
    const refresh = Promise.withResolvers<void>();
    if (editing) {
      await page.route(
        '**/api/organizations',
        async (route) => {
          await refresh.promise;
          await route.fallback();
        },
        { times: 1 }
      );
      await page.getByRole('button', { name: 'Refresh' }).click();
    }
    try {
      await open.click();
      const dialog = page.getByRole('dialog');
      const input = dialog.getByRole('textbox', { name: /Name/ });
      const navigations: string[] = [];
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) navigations.push(frame.url());
      });
      await input.fill('');
      await input.press('Enter');
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(writes).toHaveLength(0);
      await input.fill('Research');
      await input.press('Enter');
      await expect(dialog).toBeHidden();
      expect(writes).toEqual([
        editing
          ? ['PATCH', '/api/organizations/1', { name: 'Research' }]
          : ['POST', '/api/organizations', { name: 'Research', parentOrganizationId: 1 }]
      ]);
      expect(navigations).toEqual([]);
    } finally {
      refresh.resolve();
    }
  });
}

async function prepare(page: Page, locale = 'en-US', users: object[] = []) {
  const writes: UserInput[] = [];
  let reads = 0;
  let respond = async (
    body: UserInput
  ): Promise<{ status: number; json: Record<string, unknown> }> => ({
    status: 201,
    json: { user: body, temporaryPassword: 'fixture-password' }
  });
  await page.route('**/api/management/users**', () => {
    throw new Error('Unregistered legacy users API reached');
  });
  await page.route('**/api/organizations', (route) =>
    route.fulfill({
      json: {
        organizations: [
          { id: 1, name: 'Root', parentOrganizationId: null },
          { id: 2, name: 'Team', parentOrganizationId: 1 }
        ]
      }
    })
  );
  await page.route('**/api/enterprise/users**', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as UserInput;
      writes.push(body);
      const response = await respond(body);
      if (response.status === 201)
        users.push({ id: users.length + 1, ...body, fixedAdmin: false, enabled: true });
      return route.fulfill(response);
    }
    reads += 1;
    return route.fulfill({
      json: { users, page: 1, pageSize: 20, total: users.length, hasMore: false }
    });
  });
  await page.goto(`${fixture.url}?locale=${locale}`);
  const create = page.locator('.mar-table-actions').getByRole('button', {
    name: locale === 'en-US' ? 'Create user' : '创建用户',
    exact: true
  });
  await expect(create).toBeVisible();
  return {
    writes,
    reads: () => reads,
    respond: (handler: typeof respond) => {
      respond = handler;
    },
    create,
    dialog: page.getByRole('dialog', {
      name: locale === 'en-US' ? 'Create User' : '创建用户',
      exact: true
    })
  };
}

test('User filters reflow as a group and clearing the role restores the unfiltered query', async ({
  page
}) => {
  const queries: URLSearchParams[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/enterprise/users') queries.push(url.searchParams);
  });
  await prepare(page);
  const filters = page.locator('.mar-filter-row');
  const fields = filters.locator('.mar-filter-field > :last-child');
  await expect(fields).toHaveCount(4);
  for (const [width, columns] of [
    [1024, 4],
    [768, 2],
    [390, 1],
    [320, 1]
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    const bounds = await fields.evaluateAll((controls) =>
      controls.map((control) => {
        const { x, y, width, height, right } = control.getBoundingClientRect();
        return { x, y, width, height, right };
      })
    );
    expect(new Set(bounds.map(({ y }) => y)).size).toBe(4 / columns);
    for (const box of bounds) {
      expect(bounds.filter((other) => other.y === box.y)).toHaveLength(columns);
      expect(box.height).toBe(width < 768 ? 32 : 30);
      if (columns === 1) {
        expect(box.x).toBe(bounds[0]!.x);
        expect(box.width).toBe(bounds[0]!.width);
      }
      expect(box.right).toBeLessThanOrEqual(width);
    }
    if (columns === 1) {
      // Firefox can accumulate a fractional rounding error across the label and control.
      const groupRight = await filters.evaluate((el) => el.getBoundingClientRect().right);
      expect(bounds[0]!.right).toBeCloseTo(groupRight, 4);
    }
  }

  const status = filters.getByRole('combobox', { name: /Status/ });
  await status.click();
  await expect(page.getByRole('listbox')).toHaveAccessibleName('Status:');
  await status.press('Escape');
  await expect(status).toBeFocused();
  const role = filters.getByRole('combobox', { name: /Role/ });
  await role.click();
  await expect(page.getByRole('listbox')).toHaveAccessibleName('Role:');
  await expect(page.getByRole('option')).toHaveCount(3);
  await page.getByRole('option', { name: 'Member', exact: true }).click();
  await expect.poll(() => queries.at(-1)?.get('role')).toBe('MEMBER');
  await expect(page).toHaveURL(/users\.role=MEMBER/);
  await page.reload();
  await expect(role).toHaveText('Member');
  await role.hover();
  await filters.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(role).toHaveText('Select a role');
  await expect(page).not.toHaveURL(/users\.role=/);
  await expect.poll(() => queries.at(-1)?.has('role')).toBe(false);
});

for (const [locale, width] of [
  ['en-US', 1280],
  ['zh-CN', 390]
] as const) {
  test(`Registered users form clears cancelled drafts and validation in ${locale}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const ui = await prepare(page, locale);
    for (const close of ['cancel', 'escape', 'icon', 'overlay']) {
      await ui.create.click();
      const username = ui.dialog.getByRole('textbox', {
        name: locale === 'en-US' ? 'Username' : '用户名'
      });
      const email = ui.dialog.getByRole('textbox', { name: locale === 'en-US' ? 'Email' : '邮箱' });
      const nickname = ui.dialog.getByRole('textbox', {
        name: locale === 'en-US' ? 'Display Name' : '显示名称'
      });
      await expect(username).toHaveValue('');
      await expect(email).toHaveValue('');
      await expect(nickname).toHaveValue('');
      await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveCount(0);
      await username.fill('discarded');
      await email.fill('invalid-email');
      await nickname.fill('Discarded nickname');
      await ui.dialog
        .getByRole('button', { name: locale === 'en-US' ? 'Create user' : '创建用户', exact: true })
        .click();
      await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveText([
        locale === 'en-US' ? 'Enter a valid email address' : '请输入有效邮箱'
      ]);
      expect(ui.writes).toHaveLength(0);
      expect((await ui.dialog.locator('.mar-ui-dialog').boundingBox())!.width).toBeLessThanOrEqual(
        width - 32
      );
      if (close === 'cancel')
        await ui.dialog
          .getByRole('button', { name: locale === 'en-US' ? 'Cancel' : '取消', exact: true })
          .click();
      else if (close === 'escape') await page.keyboard.press('Escape');
      else if (close === 'icon') await ui.dialog.locator('.mar-ui-dialog__close').click();
      else await page.mouse.click(4, 4);
      await expect(ui.dialog).toHaveCount(0);
      await expect(ui.create).toBeFocused();
      if (close === 'escape') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(ui.create).toBeFocused();
        await expect(ui.create).toHaveCSS('outline-style', 'solid');
      }
    }
    await ui.create.click();
    await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveCount(0);
  });
}

test('Registered users form retains its existing validation and optional role/organization payload', async ({
  page
}) => {
  const ui = await prepare(page);
  await ui.create.click();
  const username = ui.dialog.getByRole('textbox', { name: 'Username' });
  const email = ui.dialog.getByRole('textbox', { name: 'Email' });
  const nickname = ui.dialog.getByRole('textbox', { name: 'Display Name' });
  const submit = ui.dialog.getByRole('button', { name: 'Create user', exact: true });
  await expect(ui.dialog.getByRole('combobox', { name: 'Role' })).toBeVisible();
  const organization = ui.dialog.getByRole('combobox', { name: /Organization/ });
  await expect(organization).toHaveValue('Root');
  await submit.click();
  await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveText(['Enter a username']);
  await username.fill('   ');
  await submit.click();
  await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveText(['Enter a username']);
  await username.fill('u'.repeat(81));
  const boundaryEmail =
    'a'.repeat(64) + '@' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(61);
  await email.fill(boundaryEmail + 'd');
  await nickname.fill('n'.repeat(81));
  await submit.click();
  await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveText([
    'The username cannot exceed 80 characters',
    'The email address cannot exceed 254 characters',
    'The display name cannot exceed 80 characters'
  ]);
  expect(ui.writes).toHaveLength(0);
  await username.fill('valid');
  await email.fill('not-an-email');
  await nickname.fill('');
  await submit.click();
  await expect(ui.dialog.locator('.mar-ui-form-item__error')).toHaveText([
    'Enter a valid email address'
  ]);
  expect(ui.writes).toHaveLength(0);
  const boundary = {
    username: 'u'.repeat(80),
    email: boundaryEmail,
    nickname: 'n'.repeat(80),
    role: 'MEMBER',
    organizationId: 1
  };
  await username.fill(boundary.username);
  await email.fill(boundary.email);
  await nickname.fill(boundary.nickname);
  await submit.click();
  const receipt = page.getByRole('dialog', { name: 'User Created', exact: true });
  await expect(receipt).toContainText('fixture-password');
  expect(ui.writes).toEqual([boundary]);
  await expect.poll(ui.reads).toBe(2);
  await receipt.getByRole('button', { name: 'Done', exact: true }).click();
  await ui.create.click();
  await username.fill('User with spaces 用户');
  await submit.click();
  await expect(ui.dialog).toHaveCount(0);
  expect(ui.writes[1]).toEqual({
    username: 'User with spaces 用户',
    role: 'MEMBER',
    organizationId: 1
  });
  await receipt.getByRole('button', { name: 'Done', exact: true }).click();
  await ui.create.click();
  await username.fill('scoped-user');
  await ui.dialog.getByRole('combobox', { name: 'Role' }).press('Enter');
  await page.getByRole('option', { name: /organization administrator/i }).click();
  await organization.click();
  await organization.fill('Team');
  const choices = ui.dialog.locator('.mar-ui-cascader__popup');
  const team = choices.getByRole('button', { name: 'Root / Team', exact: true });
  await expect(team).toBeVisible();
  await team.click();
  await expect(organization).toHaveValue(/Team/);
  await submit.click();
  await expect(receipt).toContainText('scoped-user');
  expect(ui.writes[2]).toEqual({ username: 'scoped-user', role: 'ORG_ADMIN', organizationId: 2 });
});

test('Registered users form preserves failures for correction and delivers successful credentials', async ({
  page
}) => {
  const ui = await prepare(page);
  ui.respond(async () => ({ status: 409, json: { message: 'Username already exists' } }));
  await ui.create.click();
  const username = ui.dialog.getByRole('textbox', { name: 'Username' });
  await username.fill('duplicate');
  await ui.dialog.getByRole('button', { name: 'Create user', exact: true }).click();
  await expect(page.locator('.mar-message--error')).toContainText('Username already exists');
  await expect(username).toHaveValue('duplicate');
  ui.respond(async () => ({
    status: 201,
    json: { user: { username: 'returned-user' }, temporaryPassword: 'corrected-user-password' }
  }));
  await username.fill('corrected');
  await ui.dialog.getByRole('button', { name: 'Create user', exact: true }).click();
  await expect(ui.dialog).toHaveCount(0);
  const receipt = page.getByRole('dialog', { name: 'User Created' });
  await expect(receipt).toContainText('returned-user');
  await expect(receipt).toContainText('corrected-user-password');
  await expect(page.locator('.mar-ui-table')).toContainText('corrected');
  expect(ui.writes).toHaveLength(2);
});

for (const outcome of ['success', 'failure'] as const) {
  test(`Registered users locks user creation until ${outcome} and clears the next draft`, async ({
    page
  }) => {
    const ui = await prepare(page);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    ui.respond(async () => {
      await pending;
      return outcome === 'success'
        ? {
            status: 201,
            json: { user: { username: 'old-user' }, temporaryPassword: 'old-user-password' }
          }
        : { status: 503, json: { message: 'Old request failed' } };
    });
    await ui.create.click();
    await ui.dialog.getByRole('textbox', { name: 'Username' }).fill('old-user');
    await ui.dialog.getByRole('button', { name: 'Create user', exact: true }).click();
    await expect.poll(() => ui.writes.length).toBe(1);
    const username = ui.dialog.getByRole('textbox', { name: 'Username' });
    await expect(ui.dialog.locator('.mar-ui-dialog__close')).toHaveCount(0);
    await expect(username).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(ui.dialog).toBeVisible();
    const response = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().includes('/api/enterprise/users')
    );
    release();
    await response;
    if (outcome === 'success') {
      const receipt = page.getByRole('dialog', { name: 'User Created', exact: true });
      await expect(receipt).toContainText('old-user-password');
      await expect.poll(ui.reads).toBe(2);
      await receipt.getByRole('button', { name: 'Done', exact: true }).click();
    } else {
      await expect(page.locator('.mar-message--error')).toBeVisible();
      await expect(username).toHaveValue('old-user');
      await ui.dialog.getByRole('button', { name: 'Cancel' }).click();
    }
    await ui.create.click();
    await expect(username).toHaveValue('');
    await username.fill('next-user');
    await expect(username).toHaveValue('next-user');
    await expect(ui.dialog.getByRole('button', { name: 'Create user', exact: true })).toBeEnabled();
    if (outcome === 'success') await expect(page.locator('.mar-message--error')).toHaveCount(0);
    expect(ui.writes).toHaveLength(1);
  });
}

test('Registered users refreshes the saved row without closing the next edit draft', async ({
  page
}) => {
  const users = ['alice', 'bob'].map((username, index) => ({
    id: index + 1,
    username,
    nickname: username,
    role: 'MEMBER',
    organizationId: 1,
    fixedAdmin: false,
    enabled: true
  }));
  const ui = await prepare(page, 'en-US', users);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/enterprise/users/1', async (route) => {
    await pending;
    users[0]!.nickname = 'Alice saved';
    await route.fulfill({ json: { user: users[0] } });
  });
  const row = (username: string) =>
    page.locator('.mar-ui-table').getByRole('row').filter({ hasText: username });
  const dialog = page.getByRole('dialog', { name: 'Edit User', exact: true });
  const name = dialog.getByRole('textbox', { name: 'Display Name' });
  try {
    await row('alice').getByRole('button', { name: 'Edit', exact: true }).click();
    await name.fill('Alice saved');
    const patch = page.waitForRequest(
      (request) => request.method() === 'PATCH' && request.url().endsWith('/api/enterprise/users/1')
    );
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await patch).postDataJSON()).toMatchObject({ nickname: 'Alice saved' });
    await expect(dialog.locator('.mar-ui-dialog__close')).toHaveCount(0);
    await expect(name).toBeDisabled();
    release();
    await expect(dialog).toHaveCount(0);
    await row('bob').getByRole('button', { name: 'Edit', exact: true }).click();
    await name.fill('Bob draft');
    await expect(row('alice')).toContainText('Alice saved');
    expect(ui.reads()).toBe(2);
    await expect(dialog.getByRole('textbox', { name: 'Username' })).toHaveValue('bob');
    await expect(name).toHaveValue('Bob draft');
  } finally {
    release();
  }
});

test('Registered users preserves both one-time credentials without overlapping creates', async ({
  page
}) => {
  const ui = await prepare(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let count = 0;
  ui.respond(async (body) => {
    if (++count === 1) {
      await gate;
      return { status: 201, json: { user: body, temporaryPassword: 'old-password' } };
    }
    return { status: 201, json: { user: body, temporaryPassword: 'current-password' } };
  });
  await ui.create.click();
  await ui.dialog.getByRole('textbox', { name: 'Username' }).fill('old-user');
  await ui.dialog.getByRole('button', { name: 'Create user', exact: true }).click();
  await expect.poll(() => ui.writes.length).toBe(1);
  await expect(ui.dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
  release();
  const receipt = page.getByRole('dialog', { name: 'User Created', exact: true });
  await expect(receipt).toContainText('old-password');
  await expect(receipt).toContainText('old-user');
  await receipt.getByRole('button', { name: 'Done', exact: true }).click();
  await ui.create.click();
  await ui.dialog.getByRole('textbox', { name: 'Username' }).fill('current-user');
  await ui.dialog.getByRole('button', { name: 'Create user', exact: true }).click();

  await expect.poll(ui.reads).toBe(3);
  await expect(receipt).toContainText('current-password');
  await expect(receipt).not.toContainText('old-password');
  await receipt.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(receipt).toHaveCount(0);
});

type ClipboardBehavior = 'missing' | 'non-callable' | 'throws' | 'rejects' | 'succeeds';

async function prepareCredentials(
  page: Page,
  locale: 'en-US' | 'zh-CN',
  clipboardBehavior: ClipboardBehavior
) {
  let pageErrors = 0;
  page.on('pageerror', () => {
    pageErrors += 1;
  });
  await page.addInitScript((behavior: ClipboardBehavior) => {
    const fixture = { calls: 0, copiedText: '', unhandledRejections: 0 };
    Object.defineProperty(window, '__credentialClipboardFixture', { value: fixture });
    window.addEventListener('unhandledrejection', (event) => {
      fixture.unhandledRejections += 1;
      event.preventDefault();
    });
    const writeText =
      behavior === 'missing'
        ? undefined
        : behavior === 'non-callable'
          ? null
          : (value: string) => {
              fixture.calls += 1;
              if (behavior === 'throws') throw new Error('Fixture clipboard write failed');
              if (behavior === 'rejects')
                return Promise.reject(new Error('Fixture clipboard write failed'));
              fixture.copiedText = value;
              return Promise.resolve();
            };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: behavior === 'missing' ? undefined : { writeText }
    });
  }, clipboardBehavior);
  const { create, dialog, writes } = await prepare(page, locale);
  const copy = locale === 'en-US' ? 'Copy username and password' : '复制用户名和密码';
  const createdTitle = locale === 'en-US' ? 'User Created' : '用户已创建';
  await create.click();
  await dialog
    .getByRole('textbox', { name: locale === 'en-US' ? 'Username' : '用户名' })
    .fill('fixture-user');
  await dialog
    .getByRole('button', { name: locale === 'en-US' ? 'Create user' : '创建用户', exact: true })
    .click();

  const credentials = page.getByRole('dialog', { name: createdTitle, exact: true });
  await expect(credentials).toBeVisible();
  await expect(credentials.locator('.credential-details code')).toHaveText([
    'fixture-user',
    'fixture-password'
  ]);
  return {
    credentials,
    copy: credentials.getByRole('button', { name: copy, exact: true }),
    writes,
    pageErrors: () => pageErrors,
    clipboardFixture: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __credentialClipboardFixture: {
                calls: number;
                copiedText: string;
                unhandledRejections: number;
              };
            }
          ).__credentialClipboardFixture
      )
  };
}

const manualCopyMessage = {
  'en-US': 'Unable to access the clipboard. Copy the username and password manually.',
  'zh-CN': '无法访问剪贴板，请手动复制用户名和密码。'
} as const;

for (const locale of ['en-US', 'zh-CN'] as const) {
  for (const behavior of ['missing', 'non-callable', 'throws', 'rejects'] as const) {
    test(`Registered user credentials show manual-copy feedback for ${behavior} clipboard API (${locale})`, async ({
      page
    }) => {
      const ui = await prepareCredentials(page, locale, behavior);
      await ui.copy.click();

      const errorMessage = page.locator('.mar-message--error');
      await expect(errorMessage).toHaveCount(1);
      await expect(errorMessage.locator('.mar-message-text')).toHaveText(manualCopyMessage[locale]);
      await expect(ui.credentials).toBeVisible();
      await expect(ui.credentials.locator('.credential-details code')).toHaveText([
        'fixture-user',
        'fixture-password'
      ]);
      for (const value of await ui.credentials.locator('.credential-details code').all()) {
        const box = (await value.boundingBox())!;
        const y = box.y + box.height / 2;
        await page.mouse.move(box.x + 1, y);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width - 1, y, { steps: 5 });
        await page.mouse.up();
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
          await value.textContent()
        );
      }
      await expect(errorMessage).not.toContainText('fixture-user');
      await expect(errorMessage).not.toContainText('fixture-password');
      expect(ui.writes).toHaveLength(1);
      const clipboard = await ui.clipboardFixture();
      expect(clipboard.calls).toBe(behavior === 'missing' || behavior === 'non-callable' ? 0 : 1);
      expect(clipboard.unhandledRejections).toBe(0);
      expect(ui.pageErrors()).toBe(0);
    });
  }

  test(`Registered user credentials copy the existing format on clipboard success (${locale})`, async ({
    page
  }) => {
    const ui = await prepareCredentials(page, locale, 'succeeds');
    const details = ui.credentials.locator('.credential-details');
    await expect(details.locator('input, textarea')).toHaveCount(0);
    await details.evaluate((el) => el.style.setProperty('--mar-ui-border-subtle', '#a6b7cc'));
    await expect(details.locator('.mar-ui-descriptions__item').last()).toHaveCSS(
      'border-top-color',
      'rgb(166, 183, 204)'
    );
    await ui.copy.click();
    const expectedPayload =
      locale === 'en-US'
        ? 'Username: fixture-user\nPassword: fixture-password'
        : '用户名：fixture-user\n密码：fixture-password';
    const clipboard = await ui.clipboardFixture();
    expect(clipboard.calls).toBe(1);
    expect(clipboard.copiedText).toBe(expectedPayload);
    expect(clipboard.unhandledRejections).toBe(0);
    expect(ui.pageErrors()).toBe(0);
    await expect(page.locator('.mar-message--info .mar-message-text')).toHaveText(
      locale === 'en-US' ? 'Username and password copied.' : '已复制用户名和密码。'
    );
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
    await expect(ui.credentials).toBeVisible();
    expect(ui.writes).toHaveLength(1);

    await ui.credentials.locator('.mar-ui-dialog__close').click();
    await expect(ui.credentials).toHaveCount(0);
    await page
      .locator('.mar-table-actions')
      .getByRole('button', { name: locale === 'en-US' ? 'Create user' : '创建用户', exact: true })
      .click();
    await expect(
      page.getByRole('dialog', {
        name: locale === 'en-US' ? 'Create User' : '创建用户',
        exact: true
      })
    ).toBeVisible();
    expect(ui.writes).toHaveLength(1);
  });
}

test('A suspended member can be restored without exposing deletion on active rows', async ({
  page
}) => {
  const user = {
    id: 2,
    username: 'sam',
    role: 'MEMBER',
    organizationId: 1,
    fixedAdmin: false,
    enabled: true,
    createdAt: 1000
  };
  const writes: boolean[] = [];
  await page.route('**/api/organizations', (route) =>
    route.fulfill({
      json: { organizations: [{ id: 1, name: 'Root', parentOrganizationId: null }] }
    })
  );
  await page.route('**/api/enterprise/users**', (route) => {
    if (route.request().method() === 'PATCH') {
      expect(new URL(route.request().url()).pathname).toBe('/api/enterprise/users/2/status');
      user.enabled = route.request().postDataJSON().enabled;
      writes.push(user.enabled);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({
      json: { users: [user], page: 1, pageSize: 20, total: 1, hasMore: false }
    });
  });
  await page.goto(fixture.url + '?locale=en-US&page=users');
  const row = page.getByRole('row').filter({ hasText: 'sam' });
  const action = (name: string) => row.getByRole('button', { name, exact: true });
  await expect(action('Delete')).toHaveCount(0);
  for (const name of ['Suspend', 'Restore']) {
    await action(name).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('sam');
    await dialog.getByRole('button', { name, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(action('Delete')).toHaveCount(name === 'Suspend' ? 1 : 0);
  }
  expect(writes).toEqual([false, true]);
});

test('Organization removal submits exactly the reviewed parent and asset impact', async ({
  page
}) => {
  const summary = {
    organizationId: 2,
    name: 'Studio',
    parentName: 'Root',
    parentId: 1,
    counts: { credentials: 3, templates: 1 },
    templates: [{ id: 't', name: 'Design review' }],
    sensitive: ['credential:c']
  };
  let submission: unknown;
  let blocked = true;
  await page.route('**/api/organizations**', (r) => {
    if (r.request().url().endsWith('/deletion-summary'))
      return r.fulfill({
        json: {
          summary: blocked
            ? {
                name: 'Studio',
                blockers: { tokens: 2, latestExpiry: new Date(2027, 0, 2, 14, 35, 0).getTime() }
              }
            : summary
        }
      });
    if (r.request().method() === 'DELETE') {
      submission = r.request().postDataJSON();
      return r.fulfill({ status: 204 });
    }
    return r.fulfill({
      json: {
        organizations: [
          { id: 1, name: 'Root', parentOrganizationId: null },
          { id: 2, name: 'Studio', parentOrganizationId: 1 }
        ]
      }
    });
  });
  await page.goto(fixture.url + '?locale=en-US&page=organizations');
  await page
    .getByRole('row')
    .filter({ hasText: 'Studio' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Unused Node registration tokens: 2');
  await expect(dialog).toContainText('2027-01-02 14:35:00');
  await expect(dialog).not.toContainText('SSO');
  await expect(
    dialog.getByRole('button', { name: 'Delete organization', exact: true })
  ).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(dialog).toHaveCount(0);
  expect(submission).toBeUndefined();
  blocked = false;
  await page
    .getByRole('row')
    .filter({ hasText: 'Studio' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await expect(dialog).toContainText('Design review');
  await expect(dialog).toContainText('Root');
  expect(submission).toBeUndefined();
  await dialog.getByRole('button', { name: 'Delete organization', exact: true }).click();
  await expect.poll(() => submission).toEqual(summary);
});
