import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as model from './model';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import * as workspacePaths from '../ui/src/lib/workspacePaths';
import * as remoteProjectTypes from '../ui/src/lib/remote-projects/types';

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'projects-directory.tsx'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2023 } }).outputText;
const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set(next: T) { value = next; } }); };
const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let module: typeof import('./projects-directory'), generation: number;
let handle: (path: string, method?: string, body?: unknown) => unknown;
let request: ReturnType<typeof vi.fn>;
let remoteRequest: ReturnType<typeof vi.fn>;
let app: { projects: ReturnType<typeof signal<model.Project[]>>; runtimeScope: () => { hostID: string; lease: string } | null };
function registration(body: unknown, others: { id: string; path: string }[] = []) {
  const { path, label } = body as { path: string; label: string };
  const existing = others.find(p => p.path === path && !workspacePaths.isWorkspaceId(p.id));
  const project = existing ?? { id: createProjectIdFromPath(path), path, label };
  return { project, created: !existing, settings: { projects: existing ? others : [project, ...others], activeProjectId: project.id } };
}
const listing = (route: string) => ({ path: decodeURIComponent(route.split('?path=')[1]), entries: [] });
beforeEach(() => {
  generation = 1; app = { projects: signal([]), runtimeScope: () => null } as typeof app;
  handle = path => path === '/api/projects/roots' ? { home: '/workspace', roots: ['/'] } : listing(path);
  request = vi.fn(async (...args: [string, string?, unknown?]) => handle(...args));
  remoteRequest = vi.fn(async (_host: string, ...args: [string, string?, unknown?]) => handle(...args));
  const exports = {}, storeExports = {};
  const nsh = { signal, batch: (work: () => unknown) => work(), untracked: (work: () => unknown) => work(), computed: (work: () => unknown) => work, cleanup: () => {}, effect: () => {}, keyboardFrame: () => ({ height: 0, duration: 0 }), lifecycle: () => 'active', reduceMotion: () => false, safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), Scroll: 'Scroll', Text: 'Text', View: 'View' };
  const storeSource = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'kit/store.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(storeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, { exports: storeExports, require: (id: string) => id === 'nsh' ? nsh : undefined });
  const imports: Record<string, unknown> = {
    nsh, 'nsh/base': {}, './appearance-colors': { colorScheme: () => 'dark', token: (k: string) => `token(${k})` }, './wide-layout': { paneSize: () => ({ width: 390, height: 844 }), wideLayout: () => false }, './native-select': {}, './Icon': {}, './i18n': { t: (key: string) => key }, './model': model,
    '../ui/src/lib/projectId': { createProjectIdFromPath }, '../ui/src/lib/pathNormalization': { normalizePath }, './runtime': { request, bindRemoteRequest: (_scope: unknown, target: { hostId: string }) => (...args: [string, string?, unknown?]) => remoteRequest(target.hostId, ...args) }, '../ui/src/lib/remote-projects/types': remoteProjectTypes, './state': { app, epoch: () => generation, captureHostRequest: () => request },
    '../ui/src/lib/workspacePaths': workspacePaths,
    './projects-remote-catalog': {}, './kit/store': storeExports,
    './mobile-press-motion': { mobilePressClass: () => '' }, './navigation-inset': {}, './navigation-page': {},
  };
  vm.runInNewContext(compiled, { exports, require: (id: string) => { if (!(id in imports)) throw new Error(id); return imports[id]; }, console, crypto });
  module = exports as typeof module;
});

describe('current Host workspace creation', () => {
  it('receives the Host-canonical member order and permits overlap with a single project', async () => {
    const controller = module.createProjectDirectoryController();
    controller.clone.set(true); controller.toggleWorkspace();
    expect(controller.clone()).toBe(false);
    controller.workspaceName.set('  Shared repo  ');
    controller.toggleWorkspacePath('/workspace//alias/');
    controller.toggleWorkspacePath('/workspace/alias');
    expect(controller.workspacePaths()).toEqual([]);
    controller.toggleWorkspacePath('/workspace/alias');
    controller.toggleWorkspacePath('/workspace/second/');
    const single = { id: 'single', path: '/workspace/repo', label: 'Original' };
    const project = { id: 'ws_fixture', path: '/workspace/repo', paths: ['/workspace/repo', '/workspace/second'], label: 'Shared repo' };
    handle = () => ({ project, settings: { projects: [project, single], activeProjectId: project.id } });
    expect(await controller.addWorkspace()).toEqual({ id: project.id, path: project.path, paths: project.paths, name: project.label, label: project.label });
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/yuri/workspaces', 'POST', {
      paths: ['/workspace/alias', '/workspace/second'], label: 'Shared repo', activate: true, prepend: true, createWorkspace: true,
    });
    expect(app.projects().map(row => row.id)).toEqual([project.id, single.id]);
  });

  it('requires a workspace name, keeps the draft on failure, and trusts the Host backing directory for a blank workspace', async () => {
    const controller = module.createProjectDirectoryController(); controller.toggleWorkspace();
    expect(await controller.addWorkspace()).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(controller.error()).toBe('workspace.create.nameRequired');
    controller.workspaceName.set('Scratch');
    const project = { id: 'ws_empty', path: '/host/data/workspaces/ws_empty', paths: [], label: 'Scratch' };
    handle = () => ({ project, settings: { projects: [], activeProjectId: project.id } });
    expect(await controller.addWorkspace()).toBeUndefined();
    expect(app.projects()).toEqual([]);
    expect(controller.workspaceName()).toBe('Scratch');
    handle = () => ({ project, settings: { projects: [project], activeProjectId: project.id } });
    expect(await controller.addWorkspace()).toMatchObject({ path: project.path, paths: [] });
    expect(request).toHaveBeenLastCalledWith('/api/yuri/workspaces', 'POST', { paths: [], label: 'Scratch', activate: true, prepend: true, createWorkspace: true });
  });

  it('blocks duplicate submission and discards a completed write from a retired Host', async () => {
    const controller = module.createProjectDirectoryController(); controller.toggleWorkspace(); controller.workspaceName.set('Scratch');
    const late = deferred(); handle = () => late.promise;
    const work = controller.addWorkspace();
    expect(await controller.addWorkspace()).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
    generation++;
    const project = { id: 'ws_retired', path: '/previous/workspaces/ws_retired', paths: [], label: 'Scratch' };
    late.resolve({ project, settings: { projects: [project], activeProjectId: project.id } });
    expect(await work).toBeUndefined();
    expect(app.projects()).toEqual([]);
  });
});

it('only submits a named remote workspace with paths staged on the current machine', async () => {
  app.runtimeScope = () => ({ hostID: 'hub', lease: 'lease' });
  const hosts = ['a', 'b'].map(id => ({ id, name: id, instanceId: `instance-${id}`, scopeGeneration: `scope-${id}`, source: 'direct', state: 'connected' }));
  handle = (route, method, body) => {
    if (route === '/api/hosts') return { supported: true, hubId: 'hub', hosts, projects: [] };
    if (route.endsWith('/connect')) return { host: hosts.find(host => route === `/api/hosts/${host.id}/connect`) };
    if (route === '/api/projects/roots') return { home: '/workspace', roots: ['/'] };
    if (route.startsWith('/api/projects/directories')) return { ...listing(route), entries: [] };
    if (route === '/projects' && method === 'POST') {
      const { paths, label, workspaceRequestId } = body as { paths: string[]; label: string; workspaceRequestId: string };
      return { project: { id: 'hub-ref', path: paths[0], paths, label, hostId: 'b', remoteProjectId: `ws_${workspaceRequestId}`, remoteState: 'ok' } };
    }
    throw new Error(`Unhandled test route ${route}`);
  };
  const controller = module.createProjectDirectoryController();
  await controller.discoverMachines();
  controller.chooseMachine('a'); await controller.enterMachine();
  controller.toggleWorkspace();
  expect(controller.canAddWorkspace()).toBe(false);
  expect(await controller.addRemoteProject('')).toBeUndefined();
  controller.toggleWorkspacePath('/workspace/only-a');
  expect(controller.canAddWorkspace()).toBe(true);
  expect(await controller.addRemoteProject('')).toBeUndefined();
  expect(controller.error()).toBe('workspace.create.nameRequired');
  controller.workspaceName.set('Host A');
  const lateRoots = deferred();
  remoteRequest.mockImplementationOnce(() => lateRoots.promise);
  const refresh = controller.initialize();
  controller.openMachinePicker();
  expect(await controller.addRemoteProject('')).toBeUndefined();
  controller.chooseMachine('b'); await controller.enterMachine();
  lateRoots.resolve({ home: 'F:/stale', roots: ['F:/'] }); await refresh;
  expect(controller.home()).toBe('/workspace'); expect(controller.roots()).toEqual(['/']);
  expect(controller.workspace()).toBe(false);
  expect(controller.workspaceName()).toBe('');
  expect(controller.workspacePaths()).toEqual([]);
  expect(remoteRequest.mock.calls.filter(([, route]) => route === '/projects')).toEqual([]);
  controller.toggleWorkspace();
  controller.workspaceName.set(' Host B ');
  controller.toggleWorkspacePath('/workspace/Code');
  controller.toggleWorkspacePath('/workspace/code');
  expect(await controller.addRemoteProject('')).toMatchObject({ hostId: 'b', path: '/workspace/Code', paths: ['/workspace/Code', '/workspace/code'], label: 'Host B' });
  expect(remoteRequest.mock.calls.filter(([, route]) => route === '/projects')).toEqual([['b', '/projects', 'POST', {
    paths: ['/workspace/Code', '/workspace/code'], label: 'Host B', workspaceRequestId: expect.stringMatching(/^[0-9a-f]{32}$/),
  }]]);
});

describe('native project directory acquisition (no NSH engine)', () => {
  it('canonicalizes repeated separators for target, browse parent and Host home without deleting repeated directory names', () => {
    expect(module.projectDirectoryLocation('/workspace//team///new-repo', '/workspace')).toEqual({ target: '/workspace/team/new-repo', parent: '/workspace/team', filter: 'new-repo' });
    expect(module.projectDirectoryLocation('/workspace//team///', '/workspace')).toEqual({ target: '/workspace/team', parent: '/workspace/team', filter: '' });
    expect(module.projectDirectoryLocation('~/team//new-repo', '/workspace//')).toEqual({ target: '/workspace/team/new-repo', parent: '/workspace/team', filter: 'new-repo' });
    expect(module.projectDirectoryLocation('/workspace//workspace/new-repo', '/workspace').target).toBe('/workspace/workspace/new-repo');
    expect(module.projectDirectoryLocation('C:\\workspace\\team\\new-repo', '/workspace')).toEqual({ target: 'C:/workspace/team/new-repo', parent: 'C:/workspace/team', filter: 'new-repo' });
    expect(module.projectDirectoryLocation('\\\\server\\share\\team\\new-repo', '/workspace')).toEqual({ target: '//server/share/team/new-repo', parent: '//server/share/team', filter: 'new-repo' });
  });
  it('sends canonical clone and registry paths and reuses the checkpoint across equivalent separator spellings', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize(); controller.remote.set('https://repo.example/team/repo');
    let fail = true;
    handle = (path, method, body) => path === '/api/projects/clone' ? { success: true, path: '/workspace//new-repo/' } : path.startsWith('/api/projects/directories') ? listing(path) : fail ? Promise.reject(new Error('registry unavailable')) : registration(body);
    await controller.add('/workspace//new-repo/', { clone: true });
    expect(controller.prepared()?.path).toBe('/workspace/new-repo');
    fail = false; const added = await controller.add('/workspace/new-repo', { clone: true });
    expect(added?.path).toBe('/workspace/new-repo'); expect(added?.id).toBe(createProjectIdFromPath('/workspace/new-repo'));
    expect(request.mock.calls.filter(([path]) => path === '/api/projects/clone')).toEqual([['/api/projects/clone', 'POST', { remoteUrl: 'https://repo.example/team/repo', destinationPath: '/workspace/new-repo', gitIdentityId: null }]]);
  });
  it('resolves Host home and filters all folders without reading the phone or re-fetching per leaf character', async () => {
    const controller = module.createProjectDirectoryController();
    handle = path => path === '/api/projects/roots' ? { home: '/workspace', roots: ['/'] } : { ...listing(path), entries: [{ name: 'repo', path: '/workspace/repo', isDirectory: true }, { name: '.hidden', path: '/workspace/.hidden', isDirectory: true }] };
    await controller.initialize(); expect(controller.location().parent).toBe('/workspace');
    expect(controller.visibleEntries().map(row => row.name)).toEqual(['repo']);
    controller.edit('~/r'); controller.edit('~/re'); expect(request).toHaveBeenCalledTimes(2);
    controller.edit('~/.'); expect(controller.visibleEntries().map(row => row.name)).toEqual(['.hidden']);
    controller.navigate('/workspace/repo'); expect(controller.location().parent).toBe('/workspace/repo');
    controller.parent(); expect(controller.input()).toBe('/workspace/');
    const windows = module.createProjectDirectoryController();
    handle = path => path === '/api/projects/roots' ? { home: 'C:\\Users\\test', roots: ['C:\\', 'F:\\'] } : listing(path);
    await windows.initialize(); expect(windows.roots()).toEqual(['C:/', 'F:/']);
    windows.entries.set([{ name: 'Repo', path: 'C:/Users/test/Repo' }]);
    windows.edit('~/repo'); expect(windows.createTarget()).toBe(false);
    windows.edit('~/new'); expect(windows.createTarget()).toBe(true);
    windows.navigate('F:\\dir'); windows.parent(); expect(windows.input()).toBe('F:/');
    windows.parent(); expect(windows.atRoots()).toBe(true); expect(windows.location()).toEqual({ parent: '', target: '', filter: '' });
    expect(windows.visibleEntries()).toEqual([{ name: 'C:/', path: 'C:/' }, { name: 'F:/', path: 'F:/' }]);
    const before = request.mock.calls.length;
    await windows.add('F:/'); expect(request.mock.calls.length).toBe(before);
    windows.edit('F:\\dir'); expect(windows.location()).toEqual({ parent: 'F:/', target: 'F:/dir', filter: 'dir' });
  });
  it('retains the valid folder snapshot on failure and never treats a 403 as permission to mkdir', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    controller.entries.set([{ name: 'existing', path: '/workspace/existing' }]);
    handle = () => { throw Object.assign(new Error('denied'), { status: 403 }); };
    await controller.browse(true); expect(controller.entries()).toHaveLength(1); expect(controller.missingPath()).toBe('');
    expect(await controller.add('/workspace/new')).toBeUndefined();
    expect(request.mock.calls.some(([route]) => route.endsWith('create-directory'))).toBe(false);
    expect(controller.error()).toBe('directoryExplorerDialog.toast.accessDenied');
    controller.edit('~/existing'); expect(controller.error()).toBe('');
    await controller.add('/workspace/existing'); controller.navigate('/workspace'); expect(controller.error()).toBe('');
    const denied = module.createProjectDirectoryController(); await denied.initialize(); expect(denied.home()).toBe('');
    denied.edit('/other'); expect(denied.error()).toBe('directoryExplorerDialog.toast.accessDenied');
    expect(request.mock.calls.some(([route]) => route === '/api/fs/home')).toBe(false);
    for (const status of [403, 404, 405]) {
      const limited = module.createProjectDirectoryController();
      handle = path => {
        if (path === '/api/projects/roots') throw Object.assign(new Error('restricted'), { status, code: status === 403 ? 'project_picker_restricted' : undefined });
        if (path === '/api/fs/home') return { home: '/limited' };
        if (path === '/api/fs/list?path=%2Flimited') return { entries: [] };
        throw new Error(path);
      };
      await limited.initialize(); expect(limited.listedPath()).toBe('/limited'); expect(limited.roots()).toEqual([]);
    }
  });
  it('adds only to a fresh Host registry, preserving all existing project metadata and deriving the Web ID', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    const survivor = { id: 'survivor', path: '/other', label: 'Other', icon: 'custom', defaultModel: { id: 'model' } };
    handle = (_path, _method, body) => registration(body, [survivor]);
    const added = await controller.add('/workspace/repo');
    expect(added?.id).toBe(createProjectIdFromPath('/workspace/repo'));
    expect(request).toHaveBeenLastCalledWith('/api/yuri/workspaces', 'POST', { path: '/workspace/repo', label: 'repo', activate: true, prepend: true });
    expect(app.projects().map(row => row.id)).toEqual([added!.id, 'survivor']);
  });
  it('creates only after a confirmed missing target and keeps a successful mkdir checkpoint when registry writing fails', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    controller.edit('F:/new/nested');
    for (const code of ['directory_not_found', 'not_a_directory']) {
      handle = () => { throw Object.assign(new Error(code), { status: 404, code }); };
      await controller.browse(true); expect(controller.createTarget()).toBe(code === 'directory_not_found');
    }
    controller.edit('~/new'); expect(controller.createTarget()).toBe(true);
    let writesFail = true, created = false;
    handle = (path, method, body) => {
      if (path.startsWith('/api/projects/directories')) return listing(path);
      if (path === '/api/projects/create-directory') { created = true; return { success: true, path: '/workspace/new' }; }
      if (!created) throw Object.assign(new Error('missing'), { status: 404, code: 'directory_not_found' });
      if (writesFail) throw new Error('registry unavailable');
      return registration(body);
    };
    expect(await controller.add('/workspace/new')).toBeUndefined(); expect(controller.prepared()?.path).toBe('/workspace/new');
    expect(controller.pending()).toBe(false); expect(app.projects()).toEqual([]);
    writesFail = false; expect((await controller.add('/workspace/new'))?.path).toBe('/workspace/new');
    expect(request.mock.calls.filter(([path]) => path === '/api/projects/create-directory')).toHaveLength(1);
  });
  it('never clones twice after a confirmed clone and a failed settings write; retry uses the exact identity and target', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize(); controller.remote.set('ssh://git@repo.example/team/repo'); controller.identity.set('profile');
    let fail = true;
    handle = (path, method, body) => path === '/api/projects/clone' ? { success: true, path: '/workspace/repo' } : path.startsWith('/api/projects/directories') ? listing(path) : fail ? Promise.reject(new Error('write failed')) : registration(body);
    await controller.add('/workspace/repo', { clone: true }); expect(controller.error()).toContain('write failed');
    fail = false; expect((await controller.add('/workspace/repo', { clone: true }))?.path).toBe('/workspace/repo');
    expect(request.mock.calls.filter(([path]) => path === '/api/projects/clone')).toEqual([['/api/projects/clone', 'POST', { remoteUrl: 'ssh://git@repo.example/team/repo', destinationPath: '/workspace/repo', gitIdentityId: 'profile' }]]);
  });
  it('deduplicates existing paths and never makes quick add create a vanished folder', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    const existing = { id: 'legacy', path: '/workspace/repo', label: 'Custom', color: 'info' };
    handle = () => ({ requestedPath: '/alias/repo', project: existing, created: false, settings: { projects: [{ id: 'incomplete' }, existing], activeProjectId: existing.id } });
    expect(await controller.add('/alias/repo')).toMatchObject({ id: 'legacy', path: existing.path }); expect(app.projects()).toHaveLength(1);
    handle = () => { throw Object.assign(new Error('missing'), { status: 404 }); };
    const before = request.mock.calls.length; await controller.add('/workspace/vanished', { quick: true });
    expect(request.mock.calls.slice(before).map(([route]) => route)).toEqual(['/api/yuri/workspaces']);
  });
  it('registers a standalone project even when an explicit workspace has the same primary path', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    const workspace = { id: 'ws_existing', path: '/workspace/repo', paths: ['/workspace/repo'], label: 'Workspace' };
    handle = (_path, _method, body) => registration(body, [workspace]);
    expect((await controller.add('/workspace/repo'))?.id).toBe(createProjectIdFromPath('/workspace/repo'));
    expect(app.projects().map(row => row.id)).toEqual([createProjectIdFromPath('/workspace/repo'), workspace.id]);
  });
  it('rejects malformed confirmation without publishing a fictional project', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize();
    const project = { id: 'confirmed', path: '/workspace/repo' }, settings = { projects: [project], activeProjectId: project.id };
    for (const result of [
      { project, settings, requestedPath: '/wrong' },
      { project, settings: { ...settings, activeProjectId: 'wrong' } },
      { project, settings: { ...settings, projects: [project, project] } },
      { project, settings: { ...settings, projects: [{ ...project, path: '/wrong' }] } },
    ]) {
      handle = () => result;
      expect(await controller.add(project.path)).toBeUndefined(); expect(app.projects()).toEqual([]);
    }
    handle = () => ({ projects: [] });
    expect(await controller.add('/workspace/repo')).toBeUndefined(); expect(app.projects()).toEqual([]); expect(controller.prepared()).toBeNull();
    expect(controller.error()).toContain('directoryExplorerDialog.toast.failedToAddProject');
  });
  it('fences old Host clone completion and gives the new Host a fresh page-owned controller', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize(); controller.remote.set('https://repo.example/repo');
    const late = deferred(); handle = () => late.promise; const work = controller.add('/workspace/repo', { clone: true });
    generation++; late.resolve({ success: true, path: '/workspace/repo' }); await work;
    expect(request.mock.calls.filter(([path]) => path === '/api/yuri/workspaces')).toEqual([]); expect(app.projects()).toEqual([]);
    const reads = request.mock.calls.length;
    handle = path => path === '/api/projects/roots' ? { home: '/new-home', roots: ['/'] } : listing(path); await controller.initialize();
    expect(request.mock.calls.length).toBe(reads); expect(controller.current()).toBe(false);
    const replacement = module.createProjectDirectoryController(); await replacement.initialize();
    expect(replacement.home()).toBe('/new-home'); expect(replacement.prepared()).toBeNull(); expect(replacement.remote()).toBe('');
  });
  it('ignores stale browse completion and every write after disposal', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize(); const late = deferred();
    handle = path => path.includes('first') ? late.promise : { ...listing(path), entries: [{ name: 'new', path: '/second/new', isDirectory: true }] };
    controller.input.set('/first/'); const first = controller.browse(); controller.input.set('/second/'); await controller.browse();
    late.resolve({ entries: [{ name: 'old', path: '/first/old', isDirectory: true }] }); await first;
    expect(controller.entries()[0]?.name).toBe('new'); controller.dispose(); const before = request.mock.calls.length;
    await controller.add('/workspace/repo'); expect(request.mock.calls).toHaveLength(before);
  });
  it('coalesces 50 edits in one pending parent directory and rejects a late response after returning to the previous directory', async () => {
    const controller = module.createProjectDirectoryController(); await controller.initialize(); const late = deferred(); handle = () => late.promise;
    const before = request.mock.calls.length;
    controller.edit('/another/r');
    for (let index = 0; index < 50; index++) controller.edit('/another/repo' + index);
    expect(request.mock.calls.length - before).toBe(1);
    controller.navigate('/workspace'); expect(controller.loading()).toBe(false);
    late.resolve({ entries: [{ name: 'late', path: '/another/late', isDirectory: true }] });
    for (let index = 0; index < 5; index++) await Promise.resolve();
    expect(controller.listedPath()).toBe('/workspace'); expect(controller.entries()).toEqual([]);
  });
});

describe('ProjectDirectoryPage iPad wide vs phone presentation', () => {
  type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
  function mountDirectoryPage(wide: boolean) {
    const effects: Array<() => void> = [];
    const exports = {}, storeExports = {};
    const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({ type, props: props ?? {}, children });
    const nsh = {
      signal, batch: (work: () => unknown) => work(), untracked: (work: () => unknown) => work(), computed: (work: () => unknown) => work,
      cleanup: () => {}, effect: (fn: () => void) => { effects.push(fn); },
      keyboardFrame: () => ({ height: 0, duration: 0 }), lifecycle: () => 'active', reduceMotion: () => false,
      safeArea: () => ({ top: 0, bottom: 20, left: 0, right: 0 }), Scroll: 'Scroll', Text: 'Text', View: 'View',
    };
    const storeSource = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'kit/store.ts'), 'utf8');
    vm.runInNewContext(ts.transpileModule(storeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, { exports: storeExports, require: (id: string) => id === 'nsh' ? nsh : undefined });
    // Keep JSX getters lazy by capturing controller state through a small render wrapper.
    const pageCompiled = ts.transpileModule(
      source.replace(
        'return <NavPage',
        'return () => <NavPage',
      ),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment', target: ts.ScriptTarget.ES2023 } },
    ).outputText;
    const localApp = { ...app, connection: () => ({ id: 'local', label: 'Local' }) };
    const imports: Record<string, unknown> = {
      nsh, 'nsh/base': { Button: 'Button', Input: 'Input' },
      './appearance-colors': { colorScheme: () => 'dark', token: (k: string) => `token(${k})` },
      './wide-layout': { paneSize: () => ({ width: wide ? 1024 : 390, height: 844 }), wideLayout: () => wide },
      './native-select': { NativeSelect: 'Select' }, './Icon': { Icon: 'Icon' }, './i18n': { t: (key: string) => key }, './model': model,
      '../ui/src/lib/projectId': { createProjectIdFromPath }, '../ui/src/lib/pathNormalization': { normalizePath },
      './runtime': { request, bindRemoteRequest: (_scope: unknown, target: { hostId: string }) => (...args: [string, string?, unknown?]) => remoteRequest(target.hostId, ...args) },
      '../ui/src/lib/remote-projects/types': remoteProjectTypes,
      './state': { app: localApp, epoch: () => generation, captureHostRequest: () => request },
      '../ui/src/lib/workspacePaths': workspacePaths, './projects-remote-catalog': {}, './kit/store': storeExports,
      './mobile-press-motion': { mobilePressClass: () => '' }, './navigation-inset': { androidNavigationHeaderTopInset: () => 0 }, './navigation-page': { NavPage: 'NavPage' },
    };
    vm.runInNewContext(pageCompiled, {
      exports, jsx, Fragment: 'Fragment',
      If: ({ when, children, else: fallback }: { when: unknown; children: unknown[]; else?: unknown }) => (when ? children : typeof fallback === 'function' ? (fallback as () => unknown)() : fallback ?? null),
      Each: ({ of, children }: { of: unknown[]; children: unknown[] }) => {
        const renderItem = Array.isArray(children) ? children[0] : children;
        return Array.isArray(of) && typeof renderItem === 'function' ? of.map((v, i) => (renderItem as (item: () => unknown, index: () => number) => unknown)(() => v, () => i)) : [];
      },
      require: (id: string) => { if (!(id in imports)) throw new Error(id); return imports[id]; },
      console, crypto,
    });
    const mod = exports as { ProjectDirectoryPage: (p: Record<string, unknown>) => () => VNode };
    const render = mod.ProjectDirectoryPage({ headerVisible: false, onAdded: () => {}, onRemoteAdded: () => {} });
    return { render, flushEffects: () => { for (const fn of effects) fn(); }, flushRecentEffect: () => { effects.at(-1)?.(); } };
  }
  function evalTree(node: unknown): VNode[] {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(evalTree);
    const v = node as VNode;
    if (typeof v.type === 'function') return evalTree((v.type as (p: Record<string, unknown>) => unknown)({ ...v.props, children: v.children }));
    return [v, ...v.children.flatMap(evalTree)];
  }

  it('auto-enters the local explorer with inline machine pills and recent repos on wide iPad while keeping the phone wizard untouched', async () => {
    app.runtimeScope = () => ({ hostID: 'hub', lease: 'lease' });
    const remote = { id: 'mc1', name: 'YYEEWANG-MC1', instanceId: 'inst-1', scopeGeneration: 'gen-1', source: 'relay', state: 'connected' };
    handle = route => {
      if (route === '/api/hosts') return { supported: true, hubId: 'hub', hosts: [remote], projects: [] };
      if (route === '/api/projects/roots') return { home: '/workspace', roots: ['/'] };
      if (route.startsWith('/api/projects/directories')) return { ...listing(route), entries: [{ name: 'yuri', path: '/workspace/yuri', isDirectory: true }] };
      if (route === '/api/fs/recent-repositories') return { repositories: [{ path: '/workspace/recent-app', branch: 'main' }] };
      return { projects: [] };
    };

    const wide = mountDirectoryPage(true);
    // Run initial mount effects (discoverMachines -> wide auto-enters Local -> initialize -> home/list).
    wide.flushEffects();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    // Run only the recent-repositories effect (last registered effect) once home is resolved.
    wide.flushRecentEffect();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const wideNodes = evalTree(wide.render());
    // Wide mode skips the blocking machine wizard and shows inline machine chips + path input + directory rows + recent repos.
    expect(wideNodes.some(n => n.props.testID === 'projects-directory-path')).toBe(true);
    expect(wideNodes.some(n => n.props.testID === 'projects-directory-machine-local')).toBe(true);
    expect(wideNodes.some(n => n.props.testID === 'projects-directory-machine-mc1')).toBe(true);
    expect(wideNodes.some(n => n.props.testID === 'projects-directory-recent:/workspace/recent-app')).toBe(true);
    expect(wideNodes.some(n => n.props.testID === 'projects-directory-submit')).toBe(true);

    // Phone mode stays on the machine wizard first and never fetches recent repositories.
    request.mockClear();
    const phone = mountDirectoryPage(false);
    phone.flushEffects();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const phoneNodes = evalTree(phone.render());
    expect(phoneNodes.some(n => n.props.testID === 'projects-directory-machine-mc1')).toBe(true);
    expect(phoneNodes.some(n => n.props.testID === 'projects-directory-path')).toBe(false);
    expect(request.mock.calls.some(([p]) => p === '/api/fs/recent-repositories')).toBe(false);
  });
});
