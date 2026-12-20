import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { backupTables, decodeBackup, encodeBackup, postgresEndpoint, restoreTarget } from '../scripts/backup.mjs';

test('backup encrypts binary archive and manifest, rejecting modified bytes or the wrong key', () => {
  const key = randomBytes(32);
  const archive = Buffer.concat([Buffer.from('PGDMP owner@example.test'), randomBytes(128)]);
  const manifest = { createdAt:'2026-11-20T00:00:00.000Z', fingerprint:'sensitive-demo' };
  const encrypted = encodeBackup(key, manifest, archive);
  assert.equal(encrypted.includes(archive), false);
  assert.equal(encrypted.includes(manifest.fingerprint), false);
  assert.deepEqual(decodeBackup(key, encrypted), {manifest, archive});
  assert.notDeepEqual(encodeBackup(key, manifest, archive), encrypted);
  const altered = Buffer.from(encrypted);
  altered[altered.length - 10] ^= 1;
  for (const [candidateKey, candidate] of [[key, altered], [randomBytes(32), encrypted], [key, encrypted.subarray(0, -2)]]) {
    assert.throws(() => decodeBackup(candidateKey, candidate), /authenticate/);
  }
});

test('restoring onto a source endpoint or an unmarked target is blocked', () => {
  const source = postgresEndpoint('postgresql://postgres.abcdefghijklmnopqrst:fake@aws-0-region.pooler.supabase.com/postgres?sslmode=verify-full');
  assert.throws(() => restoreTarget('postgresql://admin:fake@localhost/postgres', source), /opentoken_restore_/);
  assert.throws(() => restoreTarget('postgresql://admin:fake@restore.example.test/opentoken_restore_test?sslmode=verify-full', source), /Supabase project/);
  assert.throws(() => restoreTarget('postgresql://postgres:fake@db.abcdefghijklmnopqrst.supabase.co/postgres?sslmode=verify-full', source), /source project/);
  assert.throws(() => restoreTarget('postgresql://postgres.aaaaaaaaaaaaaaaaaaaa:fake@aws-0-region.pooler.supabase.com/postgres?sslmode=verify-full', source), /confirm/);
  assert.equal(restoreTarget('postgresql://postgres.aaaaaaaaaaaaaaaaaaaa:fake@aws-0-region.pooler.supabase.com/postgres?sslmode=verify-full', source, 'aaaaaaaaaaaaaaaaaaaa').project, 'aaaaaaaaaaaaaaaaaaaa');
  assert.equal(restoreTarget('postgresql://admin:fake@127.0.0.1:55432/opentoken_restore_test', source).local, true);
});

test('remote database connection values require TLS hostname verification', () => {
  assert.throws(() => postgresEndpoint('postgresql://u:p@db.example.test/postgres?sslmode=require'), /verify-full/);
  assert.throws(() => postgresEndpoint('postgresql://u:p@db.example.test/postgres?sslmode=verify-full&options=secret'), /plain PostgreSQL/);
  assert.equal(postgresEndpoint('postgresql://u:p%40ss@db.example.test/postgres?sslmode=verify-full').password, 'p@ss');
});

test('a hosted recovery drill requires a local fixture and explicit confirmation of the target', () => {
  const source = postgresEndpoint('postgresql://admin:fake@localhost/opentoken_restore_fixture_test');
  const target = 'postgresql://postgres.aaaaaaaaaaaaaaaaaaaa:fake@aws-0-region.pooler.supabase.com:5432/postgres?sslmode=verify-full';
  const project = 'aaaaaaaaaaaaaaaaaaaa';
  const fixture = {identity:source.identity, drillFixture:true};
  assert.throws(() => restoreTarget(target, fixture, project), /Supabase project/);
  assert.throws(() => restoreTarget(target, fixture, undefined, {drill:true}), /confirm/);
  assert.throws(() => restoreTarget(target, {identity:source.identity}, project, {drill:true}), /fixture/);
  assert.throws(() => restoreTarget(target, {...fixture, project:'bbbbbbbbbbbbbbbbbbbb'}, project, {drill:true}), /fixture/);
  assert.equal(restoreTarget(target, fixture, project, {drill:true}).project, project);
});

test('legacy and Stripe snapshots validate their explicit migration inventories', () => {
  const pilot = ['001','002','003','004'];
  assert.equal(backupTables(pilot).length,14);
  assert.deepEqual(backupTables([...pilot,'005']).filter(table=>table.includes('stripe')),
    ['gateway.stripe_events','gateway.stripe_orders','gateway.stripe_sandbox']);
  assert.equal(backupTables([...pilot,'005','006']).length,20);
  assert.equal(backupTables([...pilot,'005','006','007']).length,22);
  assert.deepEqual(backupTables([...pilot,'005','006','007','008']).filter(table=>/admin_|login_events/.test(table)),
    ['gateway.admin_audit_events','gateway.admin_roles','gateway.login_events']);
  assert.deepEqual(backupTables([...pilot,'005','006','007','008','009']),backupTables([...pilot,'005','006','007','008']));
  assert.deepEqual(backupTables([...pilot,'005','006','007','008','009','010']).filter(table=>table.startsWith('gateway.channel')),
    ['gateway.channel_probes','gateway.channel_routes','gateway.channel_versions','gateway.channels']);
  assert.deepEqual(backupTables([...pilot,'005','006','007','008','009','010','011']),
    backupTables([...pilot,'005','006','007','008','009','010']));
  assert.deepEqual(
    backupTables([...pilot,'005','006','007','008','009','010','011','012']).filter(table=>/account_states|admin_user_invites/.test(table)),
    ['gateway.account_states','gateway.admin_user_invites']);
  assert.deepEqual(backupTables([...pilot,'005','006','007','008','009','010','011','012','013']),
    backupTables([...pilot,'005','006','007','008','009','010','011','012']));
  assert.deepEqual(backupTables([...pilot,'005','006','007','008','009','010','011','012','013','014']),
    backupTables([...pilot,'005','006','007','008','009','010','011','012','013']));
  const prior = Array.from({length:14},(_,i)=>String(i+1).padStart(3,'0'));
  assert.deepEqual(backupTables([...prior,'015']),[...backupTables(prior),'gateway.setting_versions'].sort());
  assert.deepEqual(backupTables([...prior,'015','016']),backupTables([...prior,'015']));
  assert.deepEqual(backupTables([...prior,'015','016','017']),
    [...backupTables([...prior,'015','016']),'gateway.account_security','gateway.security_events'].sort());
  assert.throws(()=>backupTables([...pilot,'999']),/Unsupported migration/);
  const through17=[...prior,'015','016','017'];
  const through21=[...through17,'018','019','020','021'];
  const through23=[...through21,'022','023'];
  assert.deepEqual(backupTables([...through23,'024','025','026','027','028','029']),backupTables([...through23,'024','025','026','027','028']));
  assert.deepEqual(backupTables([...through23,'024','025','026','027','028']),[...backupTables([...through23,'024','025','026','027']),'gateway.site_brand_versions'].sort());
  assert.deepEqual(backupTables([...through23,'024','025','026','027']),[...backupTables([...through23,'024','025','026']),'gateway.console_settings_versions'].sort());
  assert.deepEqual(backupTables([...through23,'024','025','026']),[...backupTables([...through23,'024','025']),'gateway.model_runtime_versions'].sort());
  assert.deepEqual(backupTables([...through23,'024','025']),[...backupTables([...through23,'024']),'gateway.registration_versions','gateway.registration_attempts'].sort());
  assert.deepEqual(backupTables([...through23,'024']),[...backupTables(through23),'gateway.operations_versions','gateway.invite_rewards'].sort());
  assert.deepEqual(backupTables([...through21,'022','023']),backupTables([...through21,'022']));
  assert.deepEqual(backupTables([...through21,'022']),[...backupTables(through21),'gateway.quota_versions'].sort());
  assert.deepEqual(backupTables([...through17,'018','019','020']),[...backupTables([...through17,'018','019']),'gateway.pricing_versions'].sort());
  assert.deepEqual(backupTables([...through17,'018','019','020','021']),
    [...backupTables([...through17,'018','019','020']),'gateway.channel_failover'].sort());
  assert.deepEqual(backupTables([...through17,'018','019']),[...backupTables([...through17,'018']),'gateway.directory_entries','gateway.personal_discounts'].sort());
  assert.deepEqual(backupTables([...through17,'018']),[...backupTables(through17),'gateway.channel_secrets'].sort());
});
