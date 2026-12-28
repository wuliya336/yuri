import type { RouteContext } from '../../core/router.ts';

export function isProjectPickerOwner(ctx: RouteContext): boolean {
  const { auth } = ctx;
  if (!auth?.authenticated || auth.usesRelay || ctx.headers.has('x-yuri-relay-connection')) return false;
  if (auth.clientId) return auth.method === 'bearer' && auth.projectPickerOwner === true;
  return auth.method === 'cookie' || auth.method === 'loopback';
}
