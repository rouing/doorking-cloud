/**
 * @module test/fixtures/projection
 * Shared synthetic {@link DaysOfWeek} and {@link PortalProjection} test fixtures.
 */

import type { DaysOfWeek, PortalProjection } from '../../src/sdk/types.ts';

/** All-false {@link DaysOfWeek} fixture reused across projection and schedule tests. */
export const EMPTY_DAYS: DaysOfWeek = {
  sun: false,
  mon: false,
  tue: false,
  wed: false,
  thu: false,
  fri: false,
  sat: false,
};

/**
 * Builds an independent synthetic {@link PortalProjection} tagged with `tag`,
 * safe to mutate per test.
 */
export function makeProjection(tag: string): PortalProjection {
  return {
    residents: [],
    vendors: [],
    residentSettings: { residentHeader: tag, vendorHeader: 'Vendors' },
    systemInfo: {
      memory: '100',
      talkTime: '1:00',
      digitsInDirCode: '3',
      antiPassBackEnabled: false,
      serviceType: 'IP',
      modelNumber: '1835',
      areaCodes: '10 Area Codes',
      areaCodesOptions: ['10 Area Codes', '20 Area Codes'],
      dialFirst: '1',
      relays: [],
      transactionsEnabled: true,
      interfaceWith: false,
      trackerEnabled: false,
      multipleSystems: false,
      baudRate: '9600',
      timeZone: 'CST',
    },
    holdOpen: [],
    securityLevels: {},
    antiPassBack: {
      mode: 'Off',
      modeOptions: ['Off', 'Standard'],
      recordFacilityCounterEvery: 'Never',
      recordFacilityCounterEveryOptions: ['Never', 'Hourly'],
      relaysIn: {},
      relaysOut: {},
      resyncAllDevices: false,
      enableResyncList: false,
      resyncList: ['', '', '', '', ''],
      resetFacilityCounter: false,
      facilityCounter: '',
      enableScheduledResyncAll: false,
      scheduledResyncDays: { ...EMPTY_DAYS },
      scheduledResyncTime: '00:00',
    },
    relaysConfig: {
      relays: [],
      tracker1Available: false,
      tracker1Enabled: false,
      tracker2Available: false,
      tracker2Enabled: false,
    },
    deviceAssociations: [],
    facilityCodes: { enabled: false, codes: [] },
    holidays: { holidaysForSecurityLevels: false, holidays: [] },
    systemMessage: {
      mode: 'Single Line',
      singleLineMessage: tag,
      singleLineInstructions: '',
      eightLineMessages: ['', '', '', ''],
      eightLineInstructions: ['', '', '', ''],
    },
    relayElevator: { matrix: {} },
    elevatorReferences: [],
    fetchedAt: '2026-12-30T00:00:00.000Z',
  };
}
