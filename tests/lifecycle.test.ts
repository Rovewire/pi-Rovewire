import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';
import { PiHostClient } from '../src/client.js';
import { HostError, type HostErrorCode } from '../src/errors.js';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { GatewayLinkMonitor } from '../src/lifecycle.js';
import type { AdapterLifecycleAck } from '../src/protocol.js';
import { LocalHostServer } from '../src/server.js';
import {
  FakeRuntimeFactory,
  createTestEnvironment,
  detectPiPackageEntry,
  turnEntries,
  writableSyntheticEntries,
  type TestEnvironment
} from './support/fake-runtime.js';

const TOKEN = 'a'.repeat(64);
const GATEWAY = 'gateway-1';
const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

function configFor(env: TestEnvironment, factory: FakeRuntimeFactory): PiHostConfig {
  return {
    workspaces: [
      {
        id: 'ws-a',
        title: 'Workspace A',
        path: env.workspace,
        read_peers: ['alice'],
        continue_peers: ['alice'],
        create_peers: ['alice']
      }
    ],
    sessionDir: env.sessionDir,
    agentDir: env.agentDir,
    stateDir: env.stateDir,
    piCli: 'fake-pi-not-executed',
    instanceId: 'lifecycle',
    ...(pi.entry ? { piPackageEntry: pi.entry } : {}),
    runtimeFactory: factory.factory
  };
}

interface Harness {
  env: TestEnvironment;
  factory: FakeRuntimeFactory;
  host: PiHostService;
  server: LocalHostServer;
  port: number;
  client: PiHostClient;
}

async function start(t: { after(fn: () => Promise<void>): void }): Promise<Harness> {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = new PiHostService(configFor(env, factory));
  const server = new LocalHostServer({ host, token: TOKEN });
  const address = await server.listen();
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  return {
    env,
    factory,
    host,
    server,
    port: address.port,
    client: new PiHostClient({ port: address.port, token: TOKEN, peer: 'alice' })
  };
}

function hostError(code: HostErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HostError, `expected HostError, received ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function accepted(ack: AdapterLifecycleAck | 'unsupported'): AdapterLifecycleAck {
  assert.notEqual(ack, 'unsupported');
  assert.ok(typeof ack === 'object');
  return ack;
}

test('gateway_stopped marks the link offline without stopping the adapter', async (t) => {
  const { factory, client } = await start(t);

  const ack = accepted(await client.lifecycle('gateway_stopped', { gatewayInstance: GATEWAY }));
  assert.equal(ack.ok, true);
  assert.equal(ack.event, 'gateway_stopped');
  assert.equal(ack.version, 'adapter_lifecycle_v1');

  const status = await client.status();
  assert.equal(status.gateway.state, 'offline');
  assert.equal(status.gateway.gateway_instance, GATEWAY);
  // The adapter process and the Pi runtime survive a Gateway stop.
  assert.equal(status.pi.runtime, 'available');
  assert.equal(status.pi.closing, false);

  // No request is served on the stopped link.
  await assert.rejects(client.describe(), hostError('gateway_unavailable'));
  assert.equal(factory.promptCount, 0);
});

test('gateway_recovered only goes online after a token-authenticated handshake', async (t) => {
  const { client } = await start(t);

  accepted(await client.lifecycle('gateway_stopped', { gatewayInstance: GATEWAY }));
  accepted(
    await client.lifecycle('gateway_recovered', {
      gatewayInstance: GATEWAY,
      gatewayEndpoint: 'endpoint-1'
    })
  );

  const handshaking = await client.status();
  assert.equal(handshaking.gateway.state, 'handshaking');
  assert.equal(handshaking.gateway.gateway_instance, GATEWAY);
  assert.equal(handshaking.gateway.gateway_endpoint, 'endpoint-1');

  // The first token-authenticated exchange completes the handshake.
  const described = await client.describe();
  assert.equal(described.instance_id, 'lifecycle');
  const online = await client.status();
  assert.equal(online.gateway.state, 'online');
  assert.equal(typeof online.gateway.last_authenticated_at, 'string');
});

test('an unauthorized recovered handshake stays offline', async (t) => {
  const { port, client } = await start(t);
  // Reach `online` through a legitimate authenticated exchange first, then
  // stop and recover, so the link is genuinely `handshaking` when the
  // unauthorized exchange arrives.
  await client.describe();
  accepted(await client.lifecycle('gateway_stopped', { gatewayInstance: GATEWAY }));
  accepted(await client.lifecycle('gateway_recovered', { gatewayInstance: GATEWAY }));
  assert.equal((await client.status()).gateway.state, 'handshaking');

  // The handshake itself fails authentication: the link must fall back to
  // offline instead of staying in `handshaking` or turning `online`.
  const intruder = new PiHostClient({ port, token: 'b'.repeat(64), peer: 'alice' });
  await assert.rejects(intruder.describe(), hostError('authentication'));
  assert.equal((await client.status()).gateway.state, 'offline');

  // A forged lifecycle frame is rejected with ok=false and cannot resurrect it.
  const forged = accepted(await intruder.lifecycle('gateway_recovered', { gatewayInstance: GATEWAY }));
  assert.equal(forged.ok, false);
  assert.equal(forged.rehandshake, false);
  assert.equal((await client.status()).gateway.state, 'offline');
  await assert.rejects(client.describe(), hostError('gateway_unavailable'));
});

test('recovery never resubmits a prompt or replays the outbox', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  let turn = 0;
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (_message, runtime) => {
      turn += 1;
      runtime.append(...turnEntries(turn, _message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = new PiHostService(configFor(env, factory));
  const server = new LocalHostServer({ host, token: TOKEN });
  const address = await server.listen();
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const client = new PiHostClient({ port: address.port, token: TOKEN, peer: 'alice' });

  const opened = await client.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue'
  });
  const submitted = await client.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'req-before-stop',
    prompt: 'run exactly once'
  });
  assert.equal(submitted.state, 'completed');
  assert.equal(factory.promptCount, 1);

  accepted(await client.lifecycle('gateway_stopped', { gatewayInstance: GATEWAY }));
  accepted(await client.lifecycle('gateway_recovered', { gatewayInstance: GATEWAY }));
  const status = await client.describe();
  assert.equal(status.instance_id, 'lifecycle');

  // The provider call count has zero new entries after recovery.
  assert.equal(factory.promptCount, 1);
  assert.equal(factory.calls.length, 1);
});

test('an old Gateway that sends no lifecycle messages behaves as before', async (t) => {
  const { client } = await start(t);

  const described = await client.describe();
  assert.equal(described.instance_id, 'lifecycle');
  assert.equal((await client.status()).gateway.state, 'online');
  const again = await client.describe();
  assert.equal(again.host_ref, described.host_ref);
});

test('a handshaking link times out back to offline instead of reporting online', async () => {
  const monitor = new GatewayLinkMonitor({ handshakeTimeoutMs: 10 });
  monitor.observe({
    token: TOKEN,
    peer: 'alice',
    lifecycle: {
      version: 'adapter_lifecycle_v1',
      event: 'gateway_recovered',
      gateway_instance: GATEWAY,
      sent_at_unix_ms: 1
    }
  });
  assert.equal(monitor.status().state, 'handshaking');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(monitor.status().state, 'offline');
  // An idle adapter stays reachable: a late token-authenticated exchange still
  // completes the handshake instead of being refused forever.
  assert.equal(monitor.admit('alice'), true);
  assert.equal(monitor.status().state, 'online');
  monitor.close();
});

test('gateway_stopped keeps refusing requests until a recovery handshake', async () => {
  const monitor = new GatewayLinkMonitor({ handshakeTimeoutMs: 10 });
  monitor.observe({
    token: TOKEN,
    peer: 'alice',
    lifecycle: {
      version: 'adapter_lifecycle_v1',
      event: 'gateway_stopped',
      gateway_instance: GATEWAY,
      sent_at_unix_ms: 1
    }
  });
  assert.equal(monitor.admit('alice'), false, 'a stopped link refuses every request');
  monitor.close();
});
