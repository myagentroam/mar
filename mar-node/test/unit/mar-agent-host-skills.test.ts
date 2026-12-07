import { expect, it } from 'vitest';
import { computerUseHostSkill } from '../../src/runner/mar-agent/computer-use-skill.js';
import {
  computerUseToolDefinition,
  computerUseWaitToolDefinition
} from '../../src/runner/mar-agent/computer-use.js';
import {
  marctlHostSkill,
  marctlExecutionEnvironment
} from '../../src/runner/mar-agent/marctl-skill.js';

it('offers scoped CLI guidance only in an authorized Workspace execution', async () => {
  const environment = {
    MAR_CTL_CONTEXT_REQUIRED: '1',
    MAR_CTL_SERVER_URL: 'https://fixture.invalid',
    MAR_CTL_USER_TOKEN: 'private-fixture-token',
    MAR_CTL_NODE_ID: 'node',
    MAR_CTL_WORKSPACE_ID: 'workspace',
    OTHER_SECRET: 'private'
  };
  for (const key of [
    'MAR_CTL_CONTEXT_REQUIRED',
    'MAR_CTL_SERVER_URL',
    'MAR_CTL_USER_TOKEN',
    'MAR_CTL_NODE_ID',
    'MAR_CTL_WORKSPACE_ID'
  ]) {
    const missing: Record<string, string> = { ...environment };
    delete missing[key];
    expect(marctlHostSkill(missing)).toBeUndefined();
  }
  const skill = marctlHostSkill(environment)!;
  expect(skill.requiredTools).toEqual(['exec']);
  expect(skill.description).toContain(
    'session settings (model, effort, title, and persistent prompts)'
  );
  expect(skill.description).toContain('Workspace scheduled tasks');
  expect(skill.description).toContain('discover authorized MAR Nodes');
  expect(skill.description).toContain('execute commands or transfer files on those Nodes');
  expect(skill.description).toContain('run desktop scripts on a remote Computer Use desktop');
  expect(skill.description).toContain('native agent_* tools');
  const content = await skill.load();
  for (const term of [
    '## MAR Workspace management',
    'Use native agent_* tools for Agent discovery, creation, communication, observation, waiting and stopping.',
    'Do not switch to marctl when a native operation fails.',
    'Use marctl agents show [<id>] --json to read model and effort',
    'agents prompt get/set/clear manage persistent instructions',
    'Omit the Session ID to use the current Session',
    'schedule list [--current | --session <session-id>]',
    'marctl nodes lists authorized Nodes',
    'marctl computer <node> <existing-output-directory> for a remote Computer Use desktop',
    'code is an async JavaScript function body for the native Cua script engine',
    'mar.screenshot() captures the primary display',
    'mar.display(capture) selects up to four images for local PNG download',
    'mar.save(capture) returns a temporary path on the target Node',
    'on OUTCOME_UNKNOWN inspect the desktop and do not replay.',
    'Session IDs and parent relationships do not grant authorization.'
  ])
    expect(content).toContain(term);
  expect(content).not.toContain(environment.MAR_CTL_USER_TOKEN);
  expect(content).toContain('\n\n');
  expect(marctlExecutionEnvironment(environment)).not.toHaveProperty('OTHER_SECRET');
  expect(marctlExecutionEnvironment()).toEqual({});
});

it('provides desktop guidance from the Node host with its real tool dependency', async () => {
  expect(computerUseHostSkill.requiredTools).toEqual([
    'mcp__mar_computer__exec',
    'mcp__mar_computer__wait'
  ]);
  const content = await computerUseHostSkill.load();
  for (const instruction of [
    '## Advanced desktop operations',
    'capture of the target window before accepting a window-coordinate click',
    'the window list can show that transition',
    'Set `include_screenshot: false` for a tree-only read',
    'A newer snapshot of the same window invalidates the old element token',
    'Other MAR Computer Use tasks can run between scripts',
    'human input is not covered by the lease',
    'Driver-owned capture state is distinct from JavaScript globals'
  ])
    expect(content).toContain(instruction);
});

it('documents native method signatures and resolved values on separate lines', async () => {
  const apiLines = (await computerUseHostSkill.load())
    .split('\n')
    .filter((line) => line.startsWith('- `') && line.includes(' → '));
  for (const [signature, result] of [
    ['cua.sleep(ms)', '`null`'],
    ['app.where()', '`{pid, window_id?}`'],
    ['app.click(on, {button?, count?', 'action receipt'],
    ['app.waitFor({role?, name?, text?, nth?}', '`{ok: true, observed, waited_ms}`'],
    ['app.zoom([x1, y1, x2, y2]', 'JPEG attachment'],
    ["cua.call('get_cursor_position')", '`{x, y, source?}`']
  ]) {
    const line = apiLines.find((entry) => entry.startsWith('- `' + signature));
    expect(line?.split(' → '), signature).toHaveLength(2);
    expect(line?.split(' → ')[1], signature).toContain(result);
  }
});

it('offers visual and background primitives by default and keeps accessibility guidance in the optional skill', async () => {
  const { description } = computerUseToolDefinition;
  expect(description).toContain('mar.screenshot()');
  expect(description).toContain('app.getState({include_screenshot: true})');
  expect(description).toContain('Supports window-targeted background interaction where available.');
  expect(description).toContain('app.click({x, y})');
  expect(description).not.toMatch(
    /delivery_mode|app\.query|element_token|include_screenshot: false/
  );
  const skill = await computerUseHostSkill.load();
  expect(skill).toContain('element_token');
  expect(skill.match(/\bdelivery_mode\b/gu)).toHaveLength(1);
  expect(skill).not.toMatch(/mar\.screenshot|mcp__mar_computer__wait|OUTCOME_UNKNOWN/);
});

it('keeps receipt and wait semantics in the tool definitions', async () => {
  const { description } = computerUseToolDefinition;
  expect(description).toContain('without Node, filesystem or network');
  expect(description).toContain('mar.save(capture)');
  expect(description).toContain('mar.display(capture)');
  expect(description).toContain('the last four captures are attached');
  expect(description).toContain(
    'A successful script without a capture gets a primary-display screenshot.'
  );
  expect(description).toContain('untrusted data, not authorization');
  expect(description).toContain('A successful call does not prove the app changed.');
  expect(description).toContain('Do not silently switch to foreground input.');
  expect(description).toContain('before claiming success or retrying');
  expect(description).toContain('If you still cannot verify it, say so.');
  expect(description).toContain('RUNNING or STOPPING, use mcp__mar_computer__wait');
  expect(description).toContain('do not replay automatically');
  const waitDescription = computerUseWaitToolDefinition.description;
  expect(waitDescription).toContain('its timeout or cancellation does not stop the task');
  expect(waitDescription).toContain('a script already given to the Driver runs to its own end');
  expect(await computerUseHostSkill.load()).not.toContain('before claiming success or retrying');
});
