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
  expect(skill.requiredTools).toEqual(['run_command']);
  expect(skill.description).toContain('manage MAR Agent session settings');
  expect(skill.description).toContain('Workspace scheduled tasks');
  expect(skill.description).toContain('discover authorized MAR Nodes');
  expect(skill.description).toContain('execute commands or transfer files on those Nodes');
  expect(skill.description).toContain('run desktop scripts on a remote Computer Use desktop');
  expect(skill.description).toContain('native agent_* tools');
  const content = await skill.load();
  for (const term of [
    '## MAR Workspace management',
    'In the current Workspace use native agent_* tools for discovery, creation, communication, observation, waiting and stopping.',
    'run_command with login: false',
    'marctl agents send S --node N --workspace W --queue --wake --client-message-id ID',
    'activeTurnId from marctl agents view S --node N --workspace W',
    'marctl agents history S --node N --workspace W --input ID; never resubmit',
    'Do not switch to marctl when a native operation fails.',
    'Use marctl agents show [<id>] --json to read model and effort',
    'agents rename changes the title',
    'agents prompt get/set/clear manage persistent instructions',
    'Omit the Session ID to use the current Session',
    'marctl agents schedule list [--current | --session <session-id>]',
    'marnodes (marctl nodes) lists authorized Nodes',
    'marssh dev',
    'marscp -r',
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
    '## Computer Use',
    'An awaited Driver failure can throw `CuaError`',
    'Without a structured code, a Driver failure can surface as `tool_error`',
    'An exception that escapes the script stops it',
    'Captures already made remain available, but no automatic screenshot is added on failure',
    'Catching an error does not undo an action',
    'A script deadline or an outer tool failure cannot be recovered inside the script',
    'capture of the target window before accepting a window-coordinate click',
    'Do not use coordinates from a desktop screenshot or from another window',
    'the window list can show that transition',
    'Set `include_screenshot: false` for a tree-only read',
    'Rebuilding the accessibility snapshot of the same window invalidates the old element token',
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
    ['mar.screenshot()', 'primary-display capture'],
    ['mar.save(capture)', 'temporary file path'],
    ['mar.display(capture)', '`null`'],
    [`cua.call('click', {scope: 'desktop', x, y`, 'action receipt'],
    ['cua.sleep(ms)', '`null`'],
    ['app.where()', '`{pid, window_id?}`'],
    ['app.click(on, {button?, count?', 'action receipt'],
    ['app.waitFor({role?, name?, text?, nth?}', '`{ok: true, observed, waited_ms}`'],
    [
      "cua.call('get_desktop_state', {metadata_only: 'display'})",
      '`{width, height, scale_factor?}`'
    ],
    ["cua.call('get_desktop_state', {metadata_only: 'pointer'})", '`{x, y, source?}`'],
    ["cua.call('click', {scope: 'desktop', button: 'none'", 'physical pointer'],
    ["app.getState({include_screenshot: true, screenshot_format: 'jpeg'", 'JPEG attachment']
  ]) {
    const line = apiLines.find((entry) => entry.startsWith('- `' + signature));
    expect(line?.split(' → '), signature).toHaveLength(2);
    expect(line?.split(' → ')[1], signature).toContain(result);
  }
});

it('requires the Computer Use skill before scripting and keeps script APIs in the skill', async () => {
  const { description } = computerUseToolDefinition;
  expect(description).toContain(
    `Read the ${computerUseHostSkill.name} Skill before writing a desktop script.`
  );
  expect(description).toContain(
    `If it is not in context, call skill_load({name:"${computerUseHostSkill.name}"}) and wait for the guidance`
  );
  expect(computerUseHostSkill.description).not.toMatch(/optional/i);
  expect(description).toContain('Supports window-targeted background interaction where available.');
  expect(description).not.toMatch(/\b(?:app|cua|mar)\.\w+\(|delivery_mode|element_token/);
  const skill = await computerUseHostSkill.load();
  expect(skill).toContain(
    'app.getState({include_screenshot: true, include_accessibility_tree: false})'
  );
  expect(skill).toContain('element_token');
  expect(skill).toContain(
    "On macOS, clicking a non-frontmost app this way requires explicit `delivery_mode: 'foreground'`."
  );
  expect(skill).not.toMatch(/mcp__mar_computer__wait|OUTCOME_UNKNOWN/);
});

it('keeps receipt and wait semantics in the tool definitions', async () => {
  const { description } = computerUseToolDefinition;
  expect(computerUseToolDefinition.inputSchema.properties.code.description).toContain(
    'without Node, filesystem or network'
  );
  const skill = await computerUseHostSkill.load();
  expect(skill).toContain('the last four captures are attached');
  expect(skill).toContain(
    'A successful script without a capture gets a primary-display screenshot.'
  );
  expect(description).toContain('untrusted data, not authorization');
  expect(description).toContain('Actions can take effect even if a script reports an error.');
  expect(description).toContain('Do not silently switch to foreground input.');
  expect(description).toContain('before claiming success or retrying');
  expect(description).toContain('If you still cannot verify it, say so.');
  expect(description).toContain('RUNNING or STOPPING, use mcp__mar_computer__wait');
  expect(description).toContain('do not replay automatically');
  const waitDescription = computerUseWaitToolDefinition.description;
  expect(waitDescription).toContain('its timeout or cancellation does not stop the task');
  expect(waitDescription).toContain('a script already given to the Driver runs to its own end');
  expect(skill).not.toContain('before claiming success or retrying');
});
