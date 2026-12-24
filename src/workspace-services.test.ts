import { strict as assert } from 'node:assert';
import { rename } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { conflict, DETAIL_CODES, isVortexError, type PluginModule, type WorkspacePortLease,
  type WorkspaceServiceSnapshot } from '@hikoo-core/ai-law-contracts';
import { readGroup, readWorkspaceFile, writeGroup, writeWorkspaceFile, type Document } from '@hikoo-core/ai-scroll-spec';
import { deferred, fixtureHost, groupCaller, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
import { ListPrefsStore } from './list-prefs.js';
import { Members } from './members.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { GroupStore } from './store.js';
import { WorkspaceServices } from './workspace-services.js';

const workspaceId = 'main';
const lead = { workspaceId, memberId: 'lead' };
const helper = { workspaceId, memberId: 'helper' };
const helperMember = { id: helper.memberId, name: 'Helper', role: '', identity: 'worker' };
const reclaim = { workspaceId, releaseAllPorts: true };
const stopMethod = 'workspace.services.stop';
const listMethod = 'workspace.services.list';
const startMethod = 'workspace.services.start';

function service(id: string, status: WorkspaceServiceSnapshot['status'] = 'stopped', autoStart = true): WorkspaceServiceSnapshot {
  return { spec: { id, name: id, command: ['preview'], autoStart }, status };
}

async function fixture(t: TestContext, handle: (method: string, params: Document) => unknown = () => ({}),
  activeSessions?: (params: Document) => Array<{ memberId: string; recordId: string }>) {
  const calls: { method: string; capability: string; params: Document }[] = [];
  const warnings: string[] = [];
  let libraryListener: ((payload: unknown) => void) | undefined;
  const plugin: PluginModule = { ...asAiHasWrittenPlugin, activate(context) {
    const { host } = context;
    return asAiHasWrittenPlugin.activate({
      ...context, logger: { ...context.logger, warn: message => warnings.push(message) },
      host: {
        ...host,
        async callCapability<T>(capability: string, method: string, params: Document = {}, options?: { pluginId?: string }) {
          if (method === 'sessions.activeInWorkspace') return (activeSessions?.(params) ?? []) as T;
          if (capability !== 'hikoo.core' || !/^workspace\.(services|ports)\./.test(method)) {
            return host.callCapability<T>(capability, method, params, options);
          }
          calls.push({ method, capability, params });
          return await handle(method, params) as T;
        },
        onEvent(topic, listener) {
          if (topic !== 'hikoo.library-of-ai.changed') return host.onEvent(topic, listener);
          libraryListener = listener;
          return () => { libraryListener = undefined; };
        },
      },
    });
  } };
  const f = await secretaryFixture(t, {}, undefined, plugin);
  return { ...f, calls, warnings, libraryChanged: (payload: unknown) => libraryListener!(payload),
    mcp: <T = unknown>(name: string, args: Document = {}, caller = groupCaller(workspaceId, helper.memberId)) =>
      f.tool<T>(caller.callerId, name, args, caller),
    addHelper: () => writeGroup(f.root, { ...secretaryGroup, members: [...secretaryGroup.members, helperMember] }),
  };
}

test('member service tools reject injected workspace IDs and only list the caller workspace', async t => {
  const f = await fixture(t, (_, params) => {
    const owner = String(params.workspaceId), port = owner === workspaceId ? 4210 : 4211;
    const url = `https://127.0.0.1:${port}`;
    const preview = service('preview', 'ready');
    const lease: WorkspacePortLease = { workspaceId: owner, serviceId: 'preview', kind: 'managed', protocol: 'https', port, url,
      allocatedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    return { workspaceId: owner, portRange: { start: 4200, end: 4300 }, ports: [lease],
      services: [{ ...preview, port, url, fallbackFromPreferred: true,
        spec: { ...preview.spec, cwd: 'app', healthPath: '/health', port: { protocol: 'https' }, env: { PRIVATE_VALUE: 'secret' } } }] };
  });
  await f.addHelper();
  const other = 'other';
  await f.workspace(other);

  const caller = groupCaller(workspaceId, helper.memberId);
  const catalog = await f.rpc<{ tools: { name: string; annotations: { readOnlyHint: boolean } }[] }>(
    'hostMcp.tools', { name: 'hikoo-group-chat' }, caller);
  assert.equal(catalog.tools.find(tool => tool.name === 'list_services')?.annotations.readOnlyHint, true);

  for (const [name, args] of [
    ['list_services', {}],
    ['manage_service', { action: 'logs', serviceId: 'preview' }],
    ['manage_port', { action: 'release', serviceId: 'preview' }],
  ] as const) {
    await assert.rejects(f.mcp(name, { ...args, workspaceId: other }, caller), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(f.mcp('list_services', {}, groupCaller(other, helper.memberId)), { code: 'FORBIDDEN' });
  assert.equal(f.calls.length, 0);

  const listed = await f.mcp<{ workspaceId: string; portRange: Document; services: Document[]; ports: WorkspacePortLease[] }>('list_services');
  assert.deepEqual(listed.services, [{ id: 'preview', name: 'preview', status: 'ready', protocol: 'https', port: 4210,
    url: 'https://127.0.0.1:4210', fallbackFromPreferred: true, autoStart: true, healthPath: '/health' }]);
  assert.equal(listed.workspaceId, workspaceId);
  assert.deepEqual(listed.portRange, { start: 4200, end: 4300 });
  assert.deepEqual(listed.ports.map(({ workspaceId, port }) => [workspaceId, port]), [[workspaceId, 4210]]);
  const otherList = await f.mcp<typeof listed>('list_services', {}, groupCaller(other));
  assert.equal(otherList.ports[0]?.workspaceId, other);
  assert.deepEqual(f.calls.map(({ method, capability, params }) => [method, capability, params]),
    [[listMethod, 'hikoo.core', { workspaceId }], [listMethod, 'hikoo.core', { workspaceId: other }]]);

  await writeGroup(f.root, { ...secretaryGroup, members: [...secretaryGroup.members, { ...helperMember, disabled: true }] });
  await assert.rejects(f.mcp('manage_service', { action: 'stop', serviceId: 'preview' }), { code: 'FORBIDDEN' });
  assert.equal(f.calls.length, 2);
});

test('confirmed workspace and sidebar archives stop members and services before committing', async t => {
  for (const method of ['workspaces.setArchived', 'listPrefs.set']) {
    await t.test(method, async t => {
      let active: { id: string; recordId: string } | undefined, live: ReadonlyMap<string, unknown> | undefined;
      let failStop = true;
      const f = await fixture(t, async name => {
        if (name === stopMethod) {
          assert.ok(active && !live?.has(active.id));
          assert.notEqual((await readWorkspaceFile(f.root))?.archived, true);
          if (failStop) throw new Error('Core stop failed');
        }
        return { services: [] };
      }, () => active && live?.has(active.id) ? [{ memberId: 'lead', recordId: active.recordId }] : []);
      live = f.live;
      active = await f.rpc<{ id: string; recordId: string }>('members.start', lead);
      const params = method === 'listPrefs.set' ? { key: 'group:main', archived: true } : { workspaceId, archived: true };
      if (method === 'workspaces.setArchived') {
        await assert.rejects(f.rpc(method, { ...params, stopActive: true }, { callerKind: 'plugin', callerId: 'example.other' }), { code: 'FORBIDDEN' });
      }
      await assert.rejects(f.rpc(method, params), error => isVortexError(error) && error.details?.code === 'WORKSPACE_ACTIVE_SESSIONS');
      assert.ok(f.live.has(active.id));

      const archive = () => method === 'workspaces.setArchived'
        ? f.rpc(method, { ...params, stopActive: true }, { callerKind: 'plugin', callerId: 'hikoo.library-of-ai' })
        : f.rpc(method, { ...params, stopActive: true });
      await assert.rejects(archive(), /Core stop failed/);
      assert.notEqual((await readWorkspaceFile(f.root))?.archived, true);
      failStop = false;
      await archive();
      assert.equal((await readWorkspaceFile(f.root))?.archived, true);
      assert.equal((await readGroup(f.root))?.lifecycle, 'completed');
      const { listPrefs } = await f.rpc<{ listPrefs: { archived: string[] } }>('groups.list');
      assert.ok(listPrefs.archived.includes('group:main'));
      await assert.rejects(f.rpc('members.start', lead), /恢复已归档/);
      assert.deepEqual(f.calls.filter(call => call.method === stopMethod).map(call => call.params), [reclaim, reclaim]);
    });
  }
});

test('the service and port tools forward only the params for their action', async t => {
  const f = await fixture(t, (method, params) => ({ method, serviceId: params.serviceId }));
  await f.addHelper();
  const serviceId = 'preview', scoped = { workspaceId, serviceId };
  const portOptions = { protocol: 'tcp', pid: 1234, label: 'Preview' };
  const url = 'tcp://127.0.0.1:4210';
  const actions = [
    ['manage_service', { action: 'start', tailLines: 12 }, startMethod, scoped],
    ['manage_service', { action: 'stop' }, stopMethod, scoped],
    ['manage_service', { action: 'restart' }, 'workspace.services.restart', scoped],
    ['manage_service', { action: 'logs' }, 'workspace.services.logs', { ...scoped, tailLines: 80 }],
    ['manage_service', { action: 'logs', tailLines: 300 }, 'workspace.services.logs', { ...scoped, tailLines: 300 }],
    ['manage_port', { action: 'allocate', preferred: 4210, url, ...portOptions },
      'workspace.ports.allocate', { ...scoped, preferred: 4210, ...portOptions }],
    ['manage_port', { action: 'register', port: 4210, preferred: 4211, url, ...portOptions },
      'workspace.ports.register', { ...scoped, port: 4210, url, ...portOptions }],
    ['manage_port', { action: 'release', port: 4210 }, 'workspace.ports.release', scoped],
  ] as const;
  for (const [name, args, method] of actions) {
    assert.deepEqual(await f.mcp(name, { ...args, serviceId }), { method, serviceId });
  }
  await assert.rejects(f.mcp('manage_port', { action: 'register', serviceId }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.mcp('manage_port', { action: 'register', serviceId, port: 1023 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.mcp('manage_service', { action: 'logs', serviceId, tailLines: 301 }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(f.calls, actions.map(([, , method, params]) => ({ capability: 'hikoo.core', method, params })));
});

test('registration conflicts expose the requested port and optional suggested port', async t => {
  const port = 4210;
  let suggestedPort: number | undefined = 4211;
  const f = await fixture(t, () => {
    throw conflict('Busy in other-workspace at /private/other-workspace.', { code: DETAIL_CODES.PORT_CONFLICT, port,
      suggestedPort, conflict: { workspaceId: 'other-workspace', serviceId: 'private', label: 'private label' } });
  });
  await f.addHelper();
  const register = () => f.mcp('manage_port', { action: 'register', serviceId: 'preview', port });
  await assert.rejects(register(), error => {
    assert.ok(isVortexError(error));
    assert.equal(error.code, 'CONFLICT');
    assert.deepEqual(error.details, { code: DETAIL_CODES.PORT_CONFLICT, port, suggestedPort });
    assert.match(error.message, /4210.*4211/);
    assert.doesNotMatch(error.message, /private|other-workspace/);
    return true;
  });
  suggestedPort = undefined;
  await assert.rejects(register(), { code: 'CONFLICT', details: { code: DETAIL_CODES.PORT_CONFLICT, port } });
});

test('group lifecycle cleanup and Library synchronization report service stop failures', async t => {
  const cases: { name: string; run(f: Awaited<ReturnType<typeof fixture>>): Promise<unknown> }[] = [
    { name: 'stop all', run: f => f.rpc('members.stopAll', { workspaceId }) },
    { name: 'pause', run: f => f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' }) },
    { name: 'group settings', run: f => f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, lifecycle: 'completed' } }) },
    { name: 'delete group', run: f => f.rpc('groups.delete', { workspaceId }) },
    { name: 'archive synchronization from Library', async run(f) {
      f.libraryChanged({ workspaceId, archived: true, groupSynced: true });
      await until(() => f.warnings.length > 0);
    } },
    { name: 'lead changes the lifecycle through MCP',
      run: f => f.mcp('configure_group', { lifecycle: 'paused' }, groupCaller(workspaceId)) },
    { name: 'idle watcher closes a completed group',
      run: f => f.rpc('progress.set', { workspaceId, progress: { title: 'Finished', status: 'completed' } }) },
  ];
  for (const { name, run } of cases) {
    await t.test(name, async t => {
      const f = await fixture(t, () => { throw new Error('Core stop failed'); });
      await run(f);
      assert.deepEqual(f.calls, [{ method: stopMethod, capability: 'hikoo.core', params: reclaim }]);
      assert.equal(f.warnings.length, 1);
      if (name === 'idle watcher closes a completed group') assert.equal((await readWorkspaceFile(f.root))?.archived, true);
    });
  }
});

test('workspace and list archives check pending sessions and keep their state on query or stop failure', async t => {
  for (const method of ['workspaces.setArchived', 'listPrefs.set', 'listPrefs.archiveCompleted']) {
    await t.test(method, async t => {
      let pending = true, failQuery = false, failStop = true;
      const f = await fixture(t, () => {
        if (failStop) throw new Error('Core stop failed');
        return {};
      }, params => {
        if (failQuery) throw new Error('Session lookup failed');
        return pending && params.includePending === true ? [{ memberId: 'lead', recordId: 'pending' }] : [];
      });
      if (method === 'listPrefs.archiveCompleted') await writeGroup(f.root, { ...secretaryGroup, lifecycle: 'completed' });
      const initial = await readGroup(f.root);
      const archive = () => f.rpc(method, method === 'workspaces.setArchived' ? { workspaceId, archived: true }
        : method === 'listPrefs.set' ? { key: 'group:' + workspaceId, archived: true } : {});
      await assert.rejects(archive(), { details: { code: 'WORKSPACE_ACTIVE_SESSIONS' } });
      pending = false;
      failQuery = true;
      await assert.rejects(archive(), /Session lookup failed/);
      assert.deepEqual(f.calls, []);
      failQuery = false;
      await assert.rejects(archive(), /Core stop failed/);
      assert.notEqual((await readWorkspaceFile(f.root))?.archived, true);
      assert.deepEqual(await readGroup(f.root), initial);
      assert.deepEqual((await f.rpc<{ listPrefs: unknown }>('groups.list')).listPrefs, {
        pinned: [], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
      });
      failStop = false;
      await archive();
      assert.equal((await readWorkspaceFile(f.root))?.archived, true);
      assert.equal((await readGroup(f.root))?.lifecycle, 'completed');
    });
  }
});

test('stop all reclaims services and keeps the session enumeration error', async t => {
  const enumerationError = new Error('Cannot enumerate member sessions');
  const f = await fixture(t, () => { throw new Error('Core stop failed'); });
  t.mock.method(Members.prototype, 'stoppableMemberIds', async () => { throw enumerationError; });
  await assert.rejects(f.rpc('members.stopAll', { workspaceId }), error => error === enumerationError);
  assert.deepEqual(f.calls, [{ method: stopMethod, capability: 'hikoo.core', params: reclaim }]);
});

test('lifecycle mutations reclaim a committed group when preference sync fails', async t => {
  const lifecycle = 'completed';
  const transitions = {
    'groups.setLifecycle': (f: Awaited<ReturnType<typeof fixture>>) => f.rpc('groups.setLifecycle', { workspaceId, lifecycle }),
    'groups.update': (f: Awaited<ReturnType<typeof fixture>>) =>
      f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, lifecycle } }),
    configure_group: (f: Awaited<ReturnType<typeof fixture>>) => f.mcp('configure_group', { lifecycle }, groupCaller(workspaceId)),
  };
  for (const [name, run] of Object.entries(transitions)) {
    await t.test(name, async t => {
      const f = await fixture(t, () => { throw new Error('Core stop failed'); });
      const opened = await f.rpc<{ id: string }>('members.start', lead);
      const syncError = new Error('Cannot synchronize archive preferences');
      t.mock.method(ListPrefsStore.prototype, 'syncGroupArchived', async () => { throw syncError; });
      await assert.rejects(run(f), error => error === syncError);
      assert.equal((await readGroup(f.root))?.lifecycle, lifecycle);
      assert.equal((await readWorkspaceFile(f.root))?.archived, true);
      await until(() => !f.live.has(opened.id));
      assert.deepEqual(f.calls.filter(row => row.method === stopMethod), [{ method: stopMethod, capability: 'hikoo.core', params: reclaim }]);
    });
  }
});

test('archive preferences reclaim missing roots and later items in a committed batch', async t => {
  const f = await fixture(t);
  const orphan = await f.workspace('orphan');
  await rename(orphan, orphan + '-moved');
  const stopFor = (id: string) => ({ method: stopMethod, capability: 'hikoo.core', params: { ...reclaim, workspaceId: id } });
  await f.rpc('listPrefs.set', { key: 'group:orphan', archived: true });
  assert.deepEqual(f.calls, [stopFor('orphan')]);

  const syncError = new Error('Cannot synchronize the first workspace');
  t.mock.method(GroupStore.prototype, 'syncGroupArchivedFromListPrefs', async () => { throw syncError; });
  await assert.rejects(f.rpc('listPrefs.setMany', { items: [
    { key: 'group:main', archived: true },
    { key: 'group:orphan', archived: true },
    { key: 'secretary:sample', archived: true },
  ] }), error => error === syncError);
  assert.deepEqual(new Set(f.calls.slice(1)), new Set([stopFor('main'), stopFor('orphan')]));
});

test('auto-start waits for a successful member launch', async t => {
  const f = await fixture(t, method => method === listMethod ? { services: [service('preview')] } : {});
  const openError = new Error('Cannot open member session');
  let fail = true;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document) {
    if (fail && method === 'sessions.openMember') throw openError;
    return call.call(this, method, params);
  });
  await assert.rejects(f.rpc('members.start', lead), error => error === openError);
  assert.deepEqual(f.calls, []);
  fail = false;
  await f.rpc('members.start', lead);
  await until(() => f.calls.some(call => call.method === startMethod));
});

test('auto-start rechecks workspace archiving before starting services', { timeout: 5000 }, async t => {
  const list = deferred<{ services: WorkspaceServiceSnapshot[] }>(), checked = deferred<boolean>();
  const f = await fixture(t, method => method === listMethod ? list.promise : {});
  const autoStart = WorkspaceServices.prototype.autoStart;
  t.mock.method(WorkspaceServices.prototype, 'autoStart',
    function (this: WorkspaceServices, id: string, isActive: () => Promise<boolean>) {
      autoStart.call(this, id, async () => {
        const active = await isActive();
        checked.resolve(active);
        return active;
      });
    });
  await f.rpc('members.start', lead);
  const workspace = (await readWorkspaceFile(f.root))!;
  await writeWorkspaceFile(f.root, { ...workspace, archived: true });
  list.resolve({ services: [service('preview')] });
  assert.equal(await checked.promise, false);
  assert.equal(f.calls.some(call => call.method === startMethod), false);
});

test('auto-start runs once per active cycle and a manual stop survives the next member start', async t => {
  const f = await fixture(t, (method, params) => {
    if (method === listMethod) return { services: [service('broken'), service('preview'), service('ready', 'ready'),
      service('exited', 'exited'), service('manual', 'stopped', false)] };
    if (method === startMethod && params.serviceId === 'broken') throw new Error('Failed to start preview');
    return {};
  });
  await f.addHelper();
  const starts = () => f.calls.filter(call => call.method === startMethod).map(call => call.params);
  await f.rpc('members.start', lead);
  await until(() => starts().length === 2);
  assert.equal(f.warnings.length, 1);
  await f.mcp('manage_service', { action: 'stop', serviceId: 'preview' }, groupCaller(workspaceId));
  await f.rpc('members.start', helper);
  assert.equal(f.calls.filter(call => call.method === listMethod).length, 1);
  await f.rpc('members.stopAll', { workspaceId });
  await f.rpc('members.start', helper);
  await until(() => starts().length === 4);
  const cycle = ['broken', 'preview'].map(serviceId => ({ workspaceId, serviceId, waitReadyMs: 0 }));
  assert.deepEqual(starts(), [...cycle, ...cycle]);
});

test('paused and completed groups do not auto-start services when launching a member', async t => {
  const f = await fixture(t, () => ({ services: [service('preview')] }));
  for (const lifecycle of ['paused', 'completed'] as const) {
    await writeGroup(f.root, { ...secretaryGroup, lifecycle });
    await f.rpc('members.start', lead);
    await f.rpc('members.stopAll', { workspaceId });
  }
  assert.deepEqual(f.calls.map(call => [call.method, call.params]), [[stopMethod, reclaim], [stopMethod, reclaim]]);
});

test('stop all cancels a pending service listing and reclaims without waiting for it', { timeout: 5000 }, async t => {
  const initialList = deferred<{ services: WorkspaceServiceSnapshot[] }>();
  let listed = false;
  const f = await fixture(t, method => {
    if (method !== listMethod) return {};
    if (listed) return { services: [service('next-cycle')] };
    listed = true;
    return initialList.promise;
  });
  try {
    await f.rpc('members.start', lead);
    await f.rpc('members.stopAll', { workspaceId });
  } finally {
    initialList.resolve({ services: [service('expired-cycle')] });
  }
  await f.rpc('members.start', lead);
  await until(() => f.calls.some(call => call.method === startMethod));
  assert.deepEqual(f.calls.filter(call => call.method === startMethod).map(call => call.params.serviceId), ['next-cycle']);
});

test('reclaim waits for a submitted auto-start and cancels the rest of the cycle', async () => {
  const firstStart = deferred(), submitted = deferred(), order: string[] = [];
  const host = fixtureHost(async (method, params) => {
    if (method === listMethod) return { services: [service('first'), service('next')] };
    if (method === startMethod) {
      order.push(String(params.serviceId));
      if (params.serviceId === 'first') {
        submitted.resolve();
        await firstStart.promise;
        order.push('finished first');
      }
    }
    if (method === stopMethod) order.push('stop');
    return {};
  });
  const services = new WorkspaceServices(host, console);
  services.autoStart(workspaceId, async () => true);
  await submitted.promise;
  const stopping = services.reclaim(workspaceId);
  firstStart.resolve();
  await stopping;
  assert.deepEqual(order, ['first', 'finished first', 'stop']);
});
