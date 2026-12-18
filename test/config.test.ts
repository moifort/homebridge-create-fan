import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PROTOCOL_VERSION, findDuplicateIds, normalizeProtocolVersion, validateFanConfig } from '../dist/config.js';

describe('config', () => {
  it('normalises numeric and string protocol versions', () => {
    assert.equal(normalizeProtocolVersion(3.4), '3.4');
    assert.equal(normalizeProtocolVersion(3.3), '3.3');
    assert.equal(normalizeProtocolVersion('3.5'), '3.5');
    assert.equal(normalizeProtocolVersion(' 3.1 '), '3.1');
  });

  it('rejects unknown protocol versions', () => {
    assert.equal(normalizeProtocolVersion(undefined), undefined);
    assert.equal(normalizeProtocolVersion(''), undefined);
    assert.equal(normalizeProtocolVersion('4.0'), undefined);
    assert.equal(normalizeProtocolVersion(34), undefined);
    assert.equal(normalizeProtocolVersion(3.39), undefined);
    assert.equal(normalizeProtocolVersion(Number.NaN), undefined);
  });

  it('finds duplicate device ids including whitespace-padded entries', () => {
    assert.deepEqual(findDuplicateIds(['a', 'b', 'a', 'c', 'b', 'a']), ['a', 'b']);
    assert.deepEqual(findDuplicateIds(['a', ' a ']), ['a']);
    assert.deepEqual(findDuplicateIds(['a', 'b', undefined, '', '   ']), []);
  });

  it('validates and normalises a valid fan config', () => {
    const result = validateFanConfig({
      id: ' bf123 ',
      key: '1234567890abcdef',
      ip: ' 192.168.1.50 ',
      name: ' Bedroom Fan ',
      version: 3.3,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.fan.id, 'bf123');
      assert.equal(result.fan.ip, '192.168.1.50');
      assert.equal(result.fan.name, 'Bedroom Fan');
      assert.equal(result.fan.version, '3.3');
      assert.equal(result.warning, undefined);
    }
  });

  it('rejects invalid local key lengths before TuyAPI can throw', () => {
    const shortKey = validateFanConfig({ id: 'bf123', key: 'too-short', ip: '192.168.1.50', name: 'Fan' });
    assert.equal(shortKey.ok, false);
    if (!shortKey.ok) {
      assert.match(shortKey.error, /invalid Tuya local key length/);
    }

    const paddedKey = validateFanConfig({ id: 'bf123', key: ' 1234567890abcdef', ip: '192.168.1.50', name: 'Fan' });
    assert.equal(paddedKey.ok, false);
    if (!paddedKey.ok) {
      assert.match(paddedKey.error, /whitespace/);
    }
  });

  it('rejects malformed or incomplete fan entries and warns on unknown versions', () => {
    assert.equal(validateFanConfig(null).ok, false);
    assert.equal(validateFanConfig({ id: 'bf123', key: '1234567890abcdef' }).ok, false);

    const unknownVersion = validateFanConfig({
      id: 'bf123',
      key: '1234567890abcdef',
      ip: '192.168.1.50',
      version: '9.9',
    });
    assert.equal(unknownVersion.ok, true);
    if (unknownVersion.ok) {
      assert.equal(unknownVersion.fan.name, 'bf123');
      assert.equal(unknownVersion.fan.version, DEFAULT_PROTOCOL_VERSION);
      assert.ok(unknownVersion.warning?.includes('unknown protocol version'));
    }
  });
});
