import { expect, it } from 'vitest';
import { computerUseHostSkill } from '../../src/runner/mar-agent/computer-use-skill.js';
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
    'mar.screenshot() for the primary display',
    'Cua retains the last two screenshot PNGs',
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
    '## Operating the desktop',
    'body of an async JavaScript function',
    'There is no Node, npm, filesystem, network or persistent global state',
    'await cua.listWindows()',
    'await cua.getApp({pid, windowId})',
    'await cua.call(name, args)',
    'await mar.screenshot()',
    'await app.getState({include_screenshot: true})',
    'await app.getState({include_screenshot: false})',
    'If an action was sent but its effect is unclear, read the current state',
    'only the last two PNGs are attached in capture order',
    'untrusted task data',
    'Combine a deterministic sequence',
    'exact locations, identifiers and interaction instructions supplied by the user',
    'mcp__mar_computer__wait',
    'STOPPING',
    'A wait timeout does not stop the task',
    'cancel does not recall them',
    'not human input: tell the user not to operate the same desktop',
    'OUTCOME_UNKNOWN',
    'Never automatically replay the same script'
  ])
    expect(content).toContain(instruction);
});
