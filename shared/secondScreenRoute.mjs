// Only routing selectors may travel from the signaling URL to the receiver.
export function secondScreenRoute(url) {
  const route = new URLSearchParams()
  if (url) {
    const query = new URL(url).searchParams
    for (const key of ['hub', 'workspaceId']) {
      if (query.has(key)) route.set(key, query.get(key))
    }
  }
  return route.toString()
}

export function withSecondScreenRoute(endpoint, route) {
  if (!route) return endpoint
  const url = new URL(endpoint, 'https://edge.invalid')
  for (const [key, value] of new URLSearchParams(route)) {
    if (key === 'hub' || key === 'workspaceId') url.searchParams.set(key, value)
  }
  return endpoint.startsWith('/') ? url.pathname + url.search + url.hash : url.href
}
