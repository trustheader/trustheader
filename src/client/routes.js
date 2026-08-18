const knownRoutes = new Set(['/', '/domains', '/domains/new']);

export function resolveAppRoute(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';

  if (knownRoutes.has(path)) return path;
  if (path.startsWith('/domains/')) return '/domains/:domain';
  return '/';
}

export function routeLabel(pathname) {
  const route = resolveAppRoute(pathname);

  if (route === '/' || route === '/domains') return route;
  return '/domains/new';
}
