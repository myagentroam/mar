import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import {
  createResourceOwnershipService,
  type EnterpriseResourceRow
} from '../../ee/web/src/service/resource-ownership-service.js';

const personal: EnterpriseResourceRow = {
  key: 'node-1',
  resourceType: 'NODE',
  nodeId: 'node-1',
  workspaceId: null,
  label: 'Node',
  ownership: { ownerType: 'PERSONAL', ownerUserId: 2 }
};
const organization: EnterpriseResourceRow = {
  ...personal,
  key: 'node-2',
  nodeId: 'node-2',
  ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 7 }
};
let scope = effectScope();
beforeEach(() => {
  scope = effectScope();
  vi.stubGlobal('window', {
    location: { search: '', href: 'http://localhost/console?nodes.keyword=keep' },
    history: { state: { workbenchEntry: 'retained' }, replaceState: vi.fn() }
  });
});
afterEach(() => {
  scope.stop();
  vi.unstubAllGlobals();
});
function create(
  request = vi.fn(),
  edition: 'COMMUNITY' | 'ENTERPRISE' = 'ENTERPRISE',
  role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' = 'ADMIN',
  resourceType: 'NODE' | 'WORKSPACE' = 'NODE'
) {
  return scope.run(() =>
    createResourceOwnershipService(request, () => ({
      edition,
      role,
      resourceType
    }))
  )!;
}
describe('Enterprise resource ownership extension', () => {
  it('does not request enterprise directories for community edition', async () => {
    const request = vi.fn();
    const service = create(request, 'COMMUNITY');
    await service.load();
    expect(request).not.toHaveBeenCalled();
    expect(service.registrationBody('Node')).toEqual({ displayName: 'Node' });
  });
  it.each(['NODE', 'WORKSPACE'] as const)(
    'keeps member %s ownership personal without requesting protected directories',
    async (resourceType) => {
      const request = vi.fn().mockRejectedValue(new Error('Directory access forbidden'));
      const service = create(request, 'ENTERPRISE', 'MEMBER', resourceType);
      await service.load();
      expect(request).not.toHaveBeenCalled();
      expect(service.organizations.value).toEqual([]);
      expect(service.users.value).toEqual([]);
      expect(service.organizationOptions.value).toEqual([]);
      expect(service.registrationOwner.value).toBe('PERSONAL');
      expect(service.registrationBody('Personal resource')).toEqual({
        displayName: 'Personal resource'
      });
    }
  );
  it.each(['NODE', 'WORKSPACE'] as const)(
    'defaults %s to personal for both administrator roles',
    (resourceType) => {
      for (const role of ['ADMIN', 'ORG_ADMIN'] as const) {
        const service = create(vi.fn(), 'ENTERPRISE', role, resourceType);
        expect(service.scope.value).toBe('PERSONAL');
        expect(service.matches(organization)).toBe(false);
      }
    }
  );
  it('falls back to personal and clears owner filters when global access is lost', async () => {
    window.location.search = '?nodes.scope=ALL&nodes.ownerType=PERSONAL&nodes.ownerUser=2';
    const role = ref<'ADMIN' | 'ORG_ADMIN'>('ADMIN');
    const service = scope.run(() =>
      createResourceOwnershipService(vi.fn(), () => ({
        edition: 'ENTERPRISE',
        role: role.value,
        resourceType: 'NODE'
      }))
    )!;
    expect(service.ownerUserId.value).toBe(2);
    role.value = 'ORG_ADMIN';
    await nextTick();
    expect(service.scope.value).toBe('PERSONAL');
    expect(service.ownerUserId.value).toBeUndefined();
    expect(service.ownerType.value).toBe('');
    expect(window.history.replaceState).toHaveBeenLastCalledWith(
      { workbenchEntry: 'retained' },
      '',
      '/console?nodes.keyword=keep'
    );
    expect(create(vi.fn(), 'ENTERPRISE', 'ORG_ADMIN').scope.value).toBe('PERSONAL');
  });
  it('drops previous owner filters when switching scopes and ignores unauthorized URL scope', async () => {
    const service = create();
    service.scope.value = 'ALL';
    await nextTick();
    expect(window.history.replaceState).toHaveBeenLastCalledWith(
      { workbenchEntry: 'retained' },
      '',
      '/console?nodes.keyword=keep&nodes.scope=ALL'
    );
    service.ownerType.value = 'PERSONAL';
    service.ownerUserId.value = 9;
    await nextTick();
    service.scope.value = 'ORGANIZATION';
    await nextTick();
    expect(service.ownerUserId.value).toBeUndefined();
    expect(service.effectiveType.value).toBe('ORGANIZATION');
    expect(service.matches(personal)).toBe(false);
    window.location.search = '?nodes.scope=ALL&nodes.ownerUser=9&nodes.ownerType=PERSONAL';
    const member = create(vi.fn(), 'ENTERPRISE', 'MEMBER');
    expect(member.scope.value).toBe('PERSONAL');
    expect(member.ownerUserId.value).toBeUndefined();
  });
  it.each(['ALL', 'invalid', ''])(
    'clears stale owner filters when opening a personal fallback from %s',
    (requested) => {
      const query = `?nodes.scope=${requested}&nodes.ownerType=PERSONAL&nodes.ownerUser=2&nodes.organization=7&nodes.keyword=keep&workspaces.scope=ALL`;
      window.location.search = query;
      window.location.href = `http://localhost/console${query}#resources`;
      const service = create(vi.fn(), 'ENTERPRISE', 'ORG_ADMIN');
      expect(service.scope.value).toBe('PERSONAL');
      expect(window.history.replaceState).toHaveBeenCalledWith(
        { workbenchEntry: 'retained' },
        '',
        '/console?nodes.keyword=keep&workspaces.scope=ALL#resources'
      );
    }
  );
  it('loads organization and user directories and tolerates unavailable directories', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/api/organizations')
        return { organizations: [{ id: 7, name: 'Platform', parentOrganizationId: null }] };
      throw new Error('Directory unavailable');
    });
    const service = create(request);
    await service.load();
    expect(service.organizationOptions.value).toEqual([
      { value: 7, label: 'Platform', children: [] }
    ]);
    expect(service.users.value).toEqual([]);
    expect(service.label(organization)).toBe('Platform');
    expect(
      service.label({
        ...organization,
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 99 }
      })
    ).toBe('99');
  });
  it('keeps organization ownership identifiable when its directory fails to load', async () => {
    const service = create(vi.fn().mockRejectedValue(new Error('Directory unavailable')));
    await service.load();
    expect(service.label(organization)).toBe('7');
    expect(service.label(personal)).not.toBe('');
  });
  it.each(['NODE', 'WORKSPACE'] as const)(
    'does not restore stale ownership when renaming a %s',
    (resourceType) => {
      const service = create(vi.fn(), 'ENTERPRISE', 'ADMIN', resourceType);
      const row = {
        ...organization,
        resourceType,
        workspaceId: resourceType === 'WORKSPACE' ? 'workspace-1' : null
      };
      service.prepareEdit(row);
      expect(service.editBody(row, ' Renamed ')).toStrictEqual({ displayName: 'Renamed' });
    }
  );
  it('preserves scalar registration ownership and clears stale organization IDs between edits', () => {
    const service = create();
    service.registrationOwner.value = 7;
    expect(service.registrationBody('Node')).toEqual({
      displayName: 'Node',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 7 }
    });
    service.prepareEdit(organization);
    service.editOrganizationId.value = 8;
    expect(service.editBody(organization, ' Renamed ')).toEqual({
      displayName: 'Renamed',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 }
    });
    service.prepareEdit(personal);
    expect(service.editOrganizationId.value).toBeUndefined();
    expect(service.editBody(personal, ' Renamed ')).toEqual({ displayName: 'Renamed' });
  });
  it('restores valid IDs only for the selected scope', () => {
    window.location.search =
      '?nodes.scope=ALL&nodes.ownerType=PERSONAL&nodes.ownerUser=2&workspaces.scope=ORGANIZATION&workspaces.organization=7';
    expect(create().ownerUserId.value).toBe(2);
    expect(create(vi.fn(), 'ENTERPRISE', 'ADMIN', 'WORKSPACE').ownerOrganizationId.value).toBe(7);
  });
  it.each(['abc', '1e3', '0', '-2', '1.5', '9007199254740992'])(
    'ignores invalid owner IDs in scope links: %s',
    (id) => {
      window.location.search = `?nodes.scope=ALL&nodes.ownerType=PERSONAL&nodes.ownerUser=${id}&workspaces.scope=ORGANIZATION&workspaces.organization=${id}`;
      expect(create().ownerUserId.value).toBeUndefined();
      expect(
        create(vi.fn(), 'ENTERPRISE', 'ORG_ADMIN', 'WORKSPACE').ownerOrganizationId.value
      ).toBeUndefined();
    }
  );
  it('filters ownership independently while retaining common URL filter keys', async () => {
    window.location.search = '?nodes.scope=ALL';
    const service = create();
    service.ownerType.value = 'PERSONAL';
    await nextTick();
    service.ownerUserId.value = 2;
    expect(service.matches(personal)).toBe(true);
    expect(service.matches(organization)).toBe(false);
    service.ownerType.value = 'ORGANIZATION';
    await nextTick();
    expect(service.ownerUserId.value).toBeUndefined();
    service.ownerOrganizationId.value = 7;
    await nextTick();
    expect(service.matches(organization)).toBe(true);
    expect(service.matches(personal)).toBe(false);
    expect(window.history.replaceState).toHaveBeenLastCalledWith(
      { workbenchEntry: 'retained' },
      '',
      '/console?nodes.keyword=keep&nodes.scope=ALL&nodes.ownerType=ORGANIZATION&nodes.organization=7'
    );
  });
});
