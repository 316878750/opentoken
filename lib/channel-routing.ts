export type RoutePolicy = {
  priority: number;
  weight: number;
  automaticFailover: boolean;
  standbyChannelId?: string | null;
  failoverThreshold?: number;
  failoverCooldownSeconds?: number;
};

export type RouteCandidate = RoutePolicy & {
  channelId: string;
  versionId: string | null;
  effective: boolean;
  streaming: boolean;
  consecutiveFailures: number;
  cooldownUntil: string | Date | null;
};

export const defaultFailoverThreshold = 3;
export const defaultFailoverCooldownSeconds = 60;

function cooldownActive(cooldownUntil: string | Date | null, now: number) {
  const until = cooldownUntil ? new Date(cooldownUntil).getTime() : 0;
  return until > now;
}

export function routeEligible(route: RouteCandidate, options: {now: number; requireStreaming: boolean}) {
  if (!route.effective || route.weight <= 0) return false;
  if (options.requireStreaming && !route.streaming) return false;
  return !cooldownActive(route.cooldownUntil, options.now);
}

/**
 * Select one route among the candidates serving the same model and group.
 * Only effective routes outside a failover cooldown are eligible. A channel
 * named as another eligible route's standby is held in reserve and skipped
 * while any non-standby route is available. The highest available priority band
 * wins; within that band one channel is chosen by weight, with channel id as a
 * stable ordering tie-breaker.
 */
export function selectRoute<T extends RouteCandidate>(
  routes: T[],
  options: {now: number; requireStreaming: boolean; random?: () => number},
): T | null {
  const usable = routes.filter(route => routeEligible(route, options));
  if (!usable.length) return null;
  const channels = new Set(usable.map(route => route.channelId));
  const reserved = new Set(usable.flatMap(route =>
    route.automaticFailover && route.standbyChannelId && route.standbyChannelId !== route.channelId && channels.has(route.standbyChannelId)
      ? [route.standbyChannelId] : []));
  const preferred = usable.filter(route => !reserved.has(route.channelId));
  const pool = preferred.length ? preferred : usable;
  const top = Math.max(...pool.map(route => route.priority));
  const band = pool.filter(route => route.priority === top).sort((a, b) => a.channelId.localeCompare(b.channelId));
  const total = band.reduce((sum, route) => sum + route.weight, 0);
  if (total <= 0) return null;
  const random = options.random ?? Math.random;
  const roll = Math.min(Math.max(random(), 0), 0.999999999) * total;
  let acc = 0;
  for (const route of band) {
    acc += route.weight;
    if (roll < acc) return route;
  }
  return band[band.length - 1] ?? null;
}

export function shouldFailover(route: {automaticFailover: boolean; standbyChannelId?: string | null}) {
  return route.automaticFailover && !!route.standbyChannelId;
}

/**
 * True when the given failure count reaches the configured threshold while no
 * cooldown is currently active. The caller persists the new cooldown window.
 */
export function failoverOpened(
  current: {consecutiveFailures: number; cooldownUntil: string | Date | null},
  threshold: number,
  now: number,
) {
  if (cooldownActive(current.cooldownUntil, now)) return false;
  return current.consecutiveFailures >= Math.max(1, threshold);
}

/** True when recorded failures or a failover cooldown still need clearing. */
export function failoverReset(current: {consecutiveFailures: number; cooldownUntil: string | Date | null}) {
  return current.consecutiveFailures > 0 || current.cooldownUntil != null;
}

/** Transient or channel-level failures count toward automatic failover. */
export function channelFailure(status: number | null | undefined, category: string) {
  if (category === 'unverified') return false;
  if (status != null && [400, 413, 422].includes(status)) return false;
  return true;
}
