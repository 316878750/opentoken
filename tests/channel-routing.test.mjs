import assert from 'node:assert/strict';
import test from 'node:test';
import { channelFailure, failoverOpened, failoverReset, routeEligible, selectRoute, shouldFailover }
  from '../lib/channel-routing.ts';

const now = Date.parse('2026-12-18T00:00:00.000Z');
const route = (channelId, patch = {}) => ({
  channelId,
  versionId: 'version-' + channelId,
  effective: true,
  streaming: true,
  priority: 0,
  weight: 100,
  automaticFailover: false,
  standbyChannelId: null,
  consecutiveFailures: 0,
  cooldownUntil: null,
  ...patch,
});

test('only effective routes outside failover cooldown are eligible', () => {
  assert.equal(routeEligible(route('a'), {now, requireStreaming: false}), true);
  assert.equal(routeEligible(route('a', {effective: false}), {now, requireStreaming: false}), false);
  assert.equal(routeEligible(route('a', {weight: 0}), {now, requireStreaming: false}), false);
  assert.equal(routeEligible(route('a', {streaming: false}), {now, requireStreaming: true}), false);
  assert.equal(routeEligible(route('a', {streaming: false}), {now, requireStreaming: false}), true);
  assert.equal(routeEligible(route('a', {cooldownUntil: new Date(now + 60_000)}), {now, requireStreaming: false}), false);
  assert.equal(routeEligible(route('a', {cooldownUntil: new Date(now - 1)}), {now, requireStreaming: false}), true);
  assert.equal(routeEligible(route('a', {cooldownUntil: null}), {now, requireStreaming: false}), true);
});

test('selectRoute uses the highest available priority band and weighted shares inside it', () => {
  const routes = [
    route('a', {priority: 10, weight: 30, channelId: 'a'}),
    route('b', {priority: 10, weight: 70, channelId: 'b'}),
    route('c', {priority: 5, weight: 100, channelId: 'c'}),
  ];
  assert.equal(selectRoute(routes, {now, requireStreaming: false, random: () => 0}).channelId, 'a');
  assert.equal(selectRoute(routes, {now, requireStreaming: false, random: () => 0.299}).channelId, 'a');
  assert.equal(selectRoute(routes, {now, requireStreaming: false, random: () => 0.3}).channelId, 'b');
  assert.equal(selectRoute(routes, {now, requireStreaming: false, random: () => 0.999}).channelId, 'b');
  // Priority band falls back when the top band is cooling down.
  routes[0].cooldownUntil = new Date(now + 60_000);
  routes[1].cooldownUntil = new Date(now + 60_000);
  assert.equal(selectRoute(routes, {now, requireStreaming: false, random: () => 0.5}).channelId, 'c');
});

test('a standby channel is held in reserve until the primary route is unavailable', () => {
  const primary = route('primary', {priority: 20, weight: 100, automaticFailover: true, standbyChannelId: 'standby'});
  const standby = route('standby', {priority: 10, weight: 100});
  assert.equal(selectRoute([primary, standby], {now, requireStreaming: false, random: () => 0.5}).channelId, 'primary');
  assert.equal(selectRoute([{...standby, weight: 1}, primary], {now, requireStreaming: false, random: () => 0}).channelId, 'primary');
  // Primary in cooldown: standby becomes the only usable route.
  const cooled = {...primary, cooldownUntil: new Date(now + 60_000)};
  assert.equal(selectRoute([cooled, standby], {now, requireStreaming: false, random: () => 0.5}).channelId, 'standby');
  // After cooldown expires the primary returns and the standby is reserved again.
  const recovered = {...primary, cooldownUntil: new Date(now - 1)};
  assert.equal(selectRoute([recovered, standby], {now, requireStreaming: false, random: () => 0.5}).channelId, 'primary');
});

test('standby routes stream capability and standalone candidates still share traffic', () => {
  const streamingPrimary = route('primary', {streaming: false, automaticFailover: true, standbyChannelId: 'standby', priority: 20});
  const standby = route('standby', {streaming: true, priority: 10});
  assert.equal(selectRoute([streamingPrimary, standby], {now, requireStreaming: true}).channelId, 'standby');
  assert.equal(selectRoute([streamingPrimary, standby], {now, requireStreaming: false}).channelId, 'primary');
  // Two ordinary channels serve one model and group by weight.
  const left = route('left', {weight: 25, priority: 5});
  const right = route('right', {weight: 75, priority: 5});
  assert.equal(selectRoute([left, right], {now, requireStreaming: false, random: () => 0.24}).channelId, 'left');
  assert.equal(selectRoute([left, right], {now, requireStreaming: false, random: () => 0.25}).channelId, 'right');
  // A reserved channel that is itself the only option is still used.
  const onlyStandby = route('standby', {weight: 100});
  assert.equal(selectRoute([{...streamingPrimary, effective: false}, onlyStandby], {now, requireStreaming: false}).channelId, 'standby');
  assert.equal(selectRoute([], {now, requireStreaming: false}), null);
});

test('failover opens at the threshold, waits for cooldown expiry, and resets after success', () => {
  assert.equal(shouldFailover({automaticFailover: true, standbyChannelId: 'standby'}), true);
  assert.equal(shouldFailover({automaticFailover: false, standbyChannelId: 'standby'}), false);
  assert.equal(shouldFailover({automaticFailover: true, standbyChannelId: null}), false);
  assert.equal(failoverOpened({consecutiveFailures: 2, cooldownUntil: null}, 3, now), false);
  assert.equal(failoverOpened({consecutiveFailures: 3, cooldownUntil: null}, 3, now), true);
  assert.equal(failoverOpened({consecutiveFailures: 4, cooldownUntil: new Date(now + 1000)}, 3, now), false);
  assert.equal(failoverOpened({consecutiveFailures: 4, cooldownUntil: new Date(now - 1000)}, 3, now), true);
  assert.equal(failoverOpened({consecutiveFailures: 1, cooldownUntil: null}, 0, now), true);
  assert.equal(failoverReset({consecutiveFailures: 0, cooldownUntil: null}), false);
  assert.equal(failoverReset({consecutiveFailures: 1, cooldownUntil: null}), true);
  assert.equal(failoverReset({consecutiveFailures: 0, cooldownUntil: new Date(now)}), true);
  // Request-level client errors and unverified outcomes do not trip failover.
  assert.equal(channelFailure(400, 'rejected'), false);
  assert.equal(channelFailure(413, 'rejected'), false);
  assert.equal(channelFailure(422, 'rejected'), false);
  assert.equal(channelFailure(503, 'unverified'), false);
  assert.equal(channelFailure(401, 'auth'), true);
  assert.equal(channelFailure(429, 'rate_limit'), true);
  assert.equal(channelFailure(503, 'upstream'), true);
  assert.equal(channelFailure(null, 'timeout'), true);
  assert.equal(channelFailure(undefined, 'network'), true);
});
