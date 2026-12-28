import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { isProjectPickerOwner } from '../auth/project-picker.ts';
import { body, fail, json, required, route } from './http.ts';

type PrivateCheck = (canonical: string) => Promise<boolean>;

function owner(ctx: RouteContext) {
  if (!ctx.auth?.authenticated) throw fail(401, 'authentication_required');
  return isProjectPickerOwner(ctx);
}

function absolute(value: unknown) {
  const target = required(value, 'Path');
  if (!path.isAbsolute(target) || target.includes('\0') || (process.platform === 'win32' && (
    !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(target)
    || target.slice(2).split(/[\\/]/).some((part) => /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
  ))) throw fail(400, 'validation_error', 'Expected an absolute directory path');
  return path.resolve(target);
}

function directoryError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') throw fail(404, 'directory_not_found');
  if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EINVAL') throw fail(400, 'validation_error', 'Invalid directory');
  if (code === 'EEXIST') throw fail(409, 'destination_exists');
  throw error;
}

async function directory(target: string, isPrivate: PrivateCheck) {
  const canonical = await fsp.realpath(target).catch(directoryError);
  if (await isPrivate(canonical)) throw fail(403, 'access_denied');
  if (!(await fsp.stat(canonical).catch(directoryError)).isDirectory()) throw fail(400, 'validation_error', 'Expected a directory');
  return canonical;
}

export async function registrationDirectory(ctx: RouteContext, value: unknown, isPrivate: PrivateCheck,
  authorizeRead: (ctx: RouteContext, target: string) => Promise<string>) {
  const unrestricted = owner(ctx);
  const target = absolute(value);
  const authorized = unrestricted ? target : await authorizeRead(ctx, target).catch(directoryError);
  const canonical = await directory(target, isPrivate);
  if (!unrestricted && path.relative(authorized, canonical)) throw fail(403, 'access_denied');
  if (path.dirname(canonical) === canonical) throw fail(400, 'validation_error', 'A filesystem root cannot be a project');
  const handle = await fsp.opendir(canonical).catch(directoryError);
  await handle.close();
  return canonical;
}

async function existingEntry(target: string) {
  return fsp.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') directoryError(error);
  });
}

export async function projectDestination(target: string, isPrivate: PrivateCheck, canonicalize: (target: string) => Promise<string>) {
  const resolved = absolute(target);
  const destination = await canonicalize(resolved).catch(directoryError);
  if (await isPrivate(destination)) throw fail(403, 'access_denied');
  if (await existingEntry(resolved)) throw fail(409, 'destination_exists');

  let ancestor = path.dirname(resolved);
  const missing = [];
  while (!await existingEntry(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw fail(404, 'directory_not_found');
    missing.push(path.basename(ancestor));
    ancestor = parent;
  }
  let parent = await directory(ancestor, isPrivate);
  const parents = [];
  for (const name of missing.reverse()) {
    parent = path.join(parent, name);
    if (await isPrivate(parent)) throw fail(403, 'access_denied');
    parents.push(parent);
  }
  if (path.relative(path.join(parent, path.basename(resolved)), destination)) throw fail(403, 'access_denied');
  for (const folder of parents) await fsp.mkdir(folder).catch(directoryError);
  if (await existingEntry(destination)) throw fail(409, 'destination_exists');
  return destination;
}

export function registerProjectPicker(router: GatewayRouter, privateCheck: () => PrivateCheck,
  prepareDestination: (target: string) => Promise<string>,
  clone: (destination: string, remote: string, identity: unknown) => Promise<Response>) {
  const restricted = (handler: (ctx: RouteContext) => Promise<Response>) => route((ctx) => {
    if (!owner(ctx)) throw fail(403, 'project_picker_restricted');
    return handler(ctx);
  });
  const headers = { 'Cache-Control': 'no-store' };
  router.get('/api/projects/roots', restricted(async () => {
    const candidates = process.platform === 'win32' ? Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (letter) => `${letter}:\\`) : ['/'];
    const isPrivate = privateCheck();
    const drives = await Promise.all(candidates.map(async (root) => {
      try {
        await directory(root, isPrivate);
        await fsp.access(root, fsp.constants.R_OK);
        return root;
      } catch {
        return null;
      }
    }));
    return json({ home: os.homedir(), roots: drives.filter(Boolean) }, 200, headers);
  }));
  router.get('/api/projects/directories', restricted(async (ctx) => {
    const isPrivate = privateCheck();
    const requestedPath = absolute(ctx.query.get('path'));
    const root = await directory(requestedPath, isPrivate);
    const children = await fsp.readdir(root, { withFileTypes: true }).catch(directoryError);
    const entries = [];
    for (const child of children) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      const target = path.join(root, child.name);
      if (child.isSymbolicLink()) {
        if (!await directory(target, isPrivate).catch(() => null)) continue;
      } else if (await isPrivate(target)) continue;
      entries.push({ name: child.name, path: path.join(requestedPath, child.name), isDirectory: true });
    }
    return json({ path: requestedPath, entries }, 200, headers);
  }));
  router.post('/api/projects/create-directory', restricted(async (ctx) => {
    const requestedPath = absolute((await body(ctx)).path);
    const target = await prepareDestination(requestedPath);
    await fsp.mkdir(target).catch(directoryError);
    return json({ success: true, path: requestedPath });
  }));
  router.post('/api/projects/clone', restricted(async (ctx) => {
    const input = await body(ctx);
    const destination = required(input.destinationPath, 'Destination path');
    absolute(destination);
    return clone(destination, required(input.remoteUrl, 'Repository URL'), input.gitIdentityId);
  }));
}
