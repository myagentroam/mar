import { vi } from 'vitest';
import type { Conversation } from '../../../packages/protocol/src/index.js';

export function directoryItem(nodeId = 'node-1', id = 'conversation-1'): Conversation {
  return {
    nodeId,
    id,
    templateId: 'template-1',
    templateName: 'Research',
    title: 'Research',
    titleSource: 'CUSTOM',
    pinnedAt: null,
    projectId: null,
    directoryVersion: 1,
    createdAt: 1000,
    updatedAt: 2000,
    lastActivityAt: 2000,
    activity: { status: 'IDLE', version: 0, updatedAt: 0 }
  };
}
export function directoryFixture() {
  const project = { id: 'project-1', name: 'Work', createdAt: 1, pinnedAt: null };
  return {
    list: vi.fn(async () => ({ items: [directoryItem()], nextCursor: null })),
    personalAgent: vi.fn(async () => ({
      revision: 0,
      autoHandle: false,
      autoRevision: 0,
      bound: false,
      item: null
    })),
    setPersonalAgent: vi.fn(async () => ({
      revision: 1,
      autoHandle: false,
      autoRevision: 0,
      bound: true,
      item: directoryItem()
    })),
    listProjects: vi.fn(async () => ({ items: [project], nextCursor: null })),
    createProject: vi.fn(async () => project),
    movePin: vi.fn(async () => ({ ok: true })),
    updateProject: vi.fn(async () => project),
    deleteProject: vi.fn(async () => {}),
    getLocation: vi.fn(async () => ({ conversation: directoryItem(), project: null })),
    updateConversation: vi.fn(async () => ({
      ...directoryItem(),
      title: 'Renamed conversation',
      pinnedAt: 3000
    })),
    readItem: vi.fn(async (_userId: number, nodeId: string, id: string) =>
      directoryItem(nodeId, id)
    ),
    prepareCreate: vi.fn(async () => {}),
    cancelCreate: vi.fn(async () => {}),
    removeConversation: vi.fn(async () => {}),
    applyNodeChange: vi.fn(async () => directoryItem())
  };
}
