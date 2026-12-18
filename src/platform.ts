import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { FanAccessory } from './accessory.js';
import { type FanConfiguration, findDuplicateIds, validateFanConfig } from './config.js';

export type { FanConfiguration, TuyaProtocolVersion } from './config.js';

export interface PersistedFanState {
  Active: 0 | 1;
  RotationSpeed?: number;
  RotationDirection?: 0 | 1;
}

export interface PersistedLightState {
  On: boolean;
}

export type PlatformAccessoryContext = {
  device: FanConfiguration;
  fanState?: PersistedFanState;
  lightState?: PersistedLightState;
};

export class HomebridgeCreateCeilingFan implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly accessories: Map<string, PlatformAccessory<PlatformAccessoryContext>> = new Map();
  private readonly discoveredCacheUUIDs = new Set<string>();
  private readonly fanAccessories: FanAccessory[] = [];

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.log.debug('Platform:', `Finished initializing platform ${this.config.name}`);

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    this.api.on('didFinishLaunching', () => {
      this.log.debug('Platform:', 'Executed didFinishLaunching callback');
      if (!this.config.devices || !Array.isArray(this.config.devices) || this.config.devices.length === 0) {
        this.log.warn('No fans specified in the configuration.');
        this.removeStaleAccessories();
        return;
      }
      this.discoverDevices(this.config.devices);
    });

    // Close the Tuya sockets and stop every reconnect/write timer so
    // Homebridge can exit (or restart a child bridge) cleanly.
    this.api.on('shutdown', () => {
      for (const fan of this.fanAccessories) {
        fan.dispose();
      }
      this.fanAccessories.length = 0;
    });
  }

  discoverDevices(fans: unknown[]) {
    const duplicateIds = new Set(findDuplicateIds(
      fans.map(fan => (fan && typeof fan === 'object' ? (fan as Record<string, unknown>).id : undefined)),
    ));
    for (const id of duplicateIds) {
      this.log.error(
        'Platform:',
        `Skipping every fan with id "${id}" — this id appears more than once in the config. `
        + 'Each fan needs its own Tuya device ID: fix the duplicate entry and restart Homebridge.',
      );
    }

    const toRegister: PlatformAccessory<PlatformAccessoryContext>[] = [];
    const toUpdate: PlatformAccessory<PlatformAccessoryContext>[] = [];

    for (const configuredFan of fans) {
      const rawId = configuredFan && typeof configuredFan === 'object'
        && typeof (configuredFan as Record<string, unknown>).id === 'string'
        ? ((configuredFan as Record<string, unknown>).id as string).trim()
        : '';
      if (rawId && duplicateIds.has(rawId)) {
        continue;
      }

      const validation = validateFanConfig(configuredFan);
      if (!validation.ok) {
        this.log.error('Platform:', validation.error);
        continue;
      }
      if (validation.warning) {
        this.log.warn('Platform:', validation.warning);
      }

      const { fan } = validation;
      const uuid = this.api.hap.uuid.generate(fan.id);
      const existingFan = this.accessories.get(uuid);
      if (existingFan) {
        this.log.info('Platform:', `Restoring existing accessory from cache -> ${fan.name}`);
        if (existingFan.displayName !== fan.name) {
          existingFan.updateDisplayName(fan.name);
        }
        existingFan.context.device = fan;
        this.fanAccessories.push(new FanAccessory(this, existingFan));
        toUpdate.push(existingFan);
      } else {
        this.log.info('Platform:', `Adding new accessory -> ${fan.name}`);
        const accessory = new this.api.platformAccessory<PlatformAccessoryContext>(
          fan.name,
          uuid,
          this.api.hap.Categories.FAN,
        );
        accessory.context.device = fan;
        this.accessories.set(uuid, accessory);
        this.fanAccessories.push(new FanAccessory(this, accessory));
        toRegister.push(accessory);
      }
      this.discoveredCacheUUIDs.add(uuid);
    }

    if (toRegister.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister);
    }
    if (toUpdate.length > 0) {
      this.api.updatePlatformAccessories(toUpdate);
    }
    this.removeStaleAccessories();
  }

  private removeStaleAccessories() {
    const toRemove: PlatformAccessory<PlatformAccessoryContext>[] = [];
    for (const [uuid, accessory] of this.accessories) {
      if (!this.discoveredCacheUUIDs.has(uuid)) {
        this.log.info('Platform:', 'Removing existing accessory from cache ->', accessory.displayName);
        toRemove.push(accessory);
        this.accessories.delete(uuid);
      }
    }
    if (toRemove.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove);
    }
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to set up event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Platform:', 'Loading accessory from cache ->', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory as PlatformAccessory<PlatformAccessoryContext>);
  }
}
