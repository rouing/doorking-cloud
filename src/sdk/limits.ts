/**
 * @module sdk/limits
 * DoorKing DK Cloud client/hardware field limits and strict fail-closed validators.
 */

import { DkCloudValidationError } from './errors.ts';

/**
 * Field limits derived from live DK Cloud form `maxlength` attributes,
 * `main.js` validators, ASP.NET `Page_Validators`, and Series 30 hardware caps.
 */
export const FIELD_LIMITS = {
  resident: {
    name: 15,
    areaCode: 4,
    phone: 8,
    /** Max digits supported by DK Cloud (`#ddlSysInfoDigitsInDirCode`: 1..4). */
    directoryCode: 4,
    entryCode: 4,
    securityLevel: 2,
    floor: 50,
    elevatorRefnoMin: 1,
    elevatorRefnoMax: 8,
    notes: 80,
    device: 5,
    deviceNotes: 80,
  },
  vendor: {
    name: 15,
    /** Max digits supported by DK Cloud (`#ddlSysInfoDigitsInDirCode`: 1..4). */
    directoryCode: 4,
    entryCode: 4,
    securityLevel: 2,
    floor: 50,
    elevatorRefnoMin: 1,
    elevatorRefnoMax: 8,
    notes: 80,
    device: 5,
    deviceNotes: 80,
  },
  residentSettings: {
    residentHeader: 12,
    vendorHeader: 12,
  },
  systemInfo: {
    toneDigit: 1,
    entryCodeRange: 4,
  },
  securityLevel: {
    min: 2,
    max: 30,
    description: 200,
    floorLabel: 50,
  },
  antiPassBack: {
    resyncDevice: 5,
    facilityCounter: 5,
  },
  relay: {
    minIndex: 0,
    maxIndex: 18,
    description: 50,
    timeDigits: 2,
  },
  deviceAssociation: {
    device: 9,
    range: 5,
  },
  facilityCode: {
    codeDigits: 3,
  },
  holiday: {
    /** Series 30 hardware supports holiday sequences 1..32. */
    minSeq: 1,
    maxSeq: 32,
    name: 15,
  },
  systemMessage: {
    singleLineMessage: 48,
    singleLineInstructions: 52,
    eightLineMax: 20,
  },
  elevatorReference: {
    textMax: 15,
  },
  preferences: {
    min: 1,
    max: 9999,
  },
} as const;

/** Asserts that an optional string does not exceed `max` characters. */
export function assertMaxLength(fieldName: string, value: string | undefined, max: number): void {
  if (value !== undefined && value.length > max) {
    throw new DkCloudValidationError(
      `${fieldName} exceeds DoorKing maximum length of ${max} characters (got ${value.length}).`,
      { fieldName, length: value.length, max },
    );
  }
}

/** Matches `""` (none) or `"1".."64"` without leading zeros or whitespace. */
export const STAGED_FLOOR_REGEX = /^(?:|[1-9]|[1-5][0-9]|6[0-4])$/;

/** True when `value` is `""` (none) or `"1".."64"` without leading zeros or whitespace. */
export function isValidStagedFloor(value: string): boolean {
  return STAGED_FLOOR_REGEX.test(value);
}

/** Asserts that an optional staged floor is `""` or `"1".."64"` without leading zeros. */
export function assertStagedFloor(value: string | undefined): void {
  if (value !== undefined && !isValidStagedFloor(value)) {
    throw new DkCloudValidationError(
      'floor must be empty or an integer between 1 and 64 without leading zeros.',
      { fieldName: 'floor' },
    );
  }
}

/** Asserts that an optional elevator reference is empty or an integer in `1..8`. */
export function assertElevatorRef(value: string | number | undefined): void {
  if (value === undefined || value === '') {
    return;
  }
  const n = Number(value);
  if (
    !Number.isInteger(n) ||
    n < FIELD_LIMITS.resident.elevatorRefnoMin ||
    n > FIELD_LIMITS.resident.elevatorRefnoMax
  ) {
    throw new DkCloudValidationError(
      `elevatorRefno must be an integer between ${FIELD_LIMITS.resident.elevatorRefnoMin} and ${FIELD_LIMITS.resident.elevatorRefnoMax}.`,
      { fieldName: 'elevatorRefno' },
    );
  }
}

/** Asserts that `value` is an integer within `[min, max]`. */
export function assertIntegerRange(
  fieldName: string,
  value: number,
  min: number,
  max: number,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new DkCloudValidationError(`${fieldName} must be an integer between ${min} and ${max}.`, {
      fieldName,
      min,
      max,
    });
  }
}

/** Asserts that `value` is an editable security level (`"02".."30"` or `2..30`). */
export function assertSecurityLevel(value: string | number): void {
  const n = typeof value === 'number' ? value : /^\d{1,2}$/.test(value) ? Number(value) : NaN;
  assertIntegerRange(
    'securityLevel',
    n,
    FIELD_LIMITS.securityLevel.min,
    FIELD_LIMITS.securityLevel.max,
  );
}

/** Asserts that `value` is a valid relay index (`0..18`, or `0..maxIndex` if overridden). */
export function assertRelayIndex(
  value: number,
  maxIndex: number = FIELD_LIMITS.relay.maxIndex,
): void {
  assertIntegerRange('relayIndex', value, FIELD_LIMITS.relay.minIndex, maxIndex);
}

/** Asserts that `seq` is a valid Series 30 holiday sequence (`1..32`). */
export function assertHolidaySeq(seq: number): void {
  assertIntegerRange('holiday.seq', seq, FIELD_LIMITS.holiday.minSeq, FIELD_LIMITS.holiday.maxSeq);
}

/** Asserts that `historyEntries` is an integer within `1..9999`. */
export function assertPreferencesHistoryEntries(historyEntries: number): void {
  assertIntegerRange(
    'preferences.historyEntries',
    historyEntries,
    FIELD_LIMITS.preferences.min,
    FIELD_LIMITS.preferences.max,
  );
}

/** Asserts that mutually exclusive Anti-Pass Back resync flags are not both enabled. */
export function assertAntiPassBackExclusivity(
  resyncAllDevices: boolean,
  enableResyncList: boolean,
): void {
  if (resyncAllDevices && enableResyncList) {
    throw new DkCloudValidationError(
      'antiPassBack.resyncAllDevices and antiPassBack.enableResyncList cannot both be true.',
      { fieldName: 'antiPassBack' },
    );
  }
}
