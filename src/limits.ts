/**
 * DoorKing DK Cloud client/hardware field limits discovered from live form
 * `maxlength` attributes, `main.js` validators, and ASP.NET `Page_Validators`.
 */
export const FIELD_LIMITS = {
  resident: {
    name: 15,
    areaCode: 4,
    phone: 8,
    /** Max digits supported by DK Cloud (#ddlSysInfoDigitsInDirCode: 1..4) */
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
    /** Max digits supported by DK Cloud (#ddlSysInfoDigitsInDirCode: 1..4) */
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
    talkTimeMin: "0:00",
    talkTimeMax: "4:15",
    toneDigit: 1,
    entryCodeRange: 4,
  },
  securityLevel: {
    description: 200,
    floorLabel: 50,
  },
  antiPassBack: {
    resyncDevice: 5,
    facilityCounter: 5,
  },
  relay: {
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
    name: 15,
  },
  systemMessage: {
    singleLineMessage: 48,
    singleLineInstructions: 52,
  },
  elevatorReference: {
    relayTimeMin: "0:01",
    relayTimeMax: "4:15",
  },
} as const;

export function assertMaxLength(fieldName: string, value: string | undefined, max: number): void {
  if (value !== undefined && value.length > max) {
    throw new RangeError(
      `${fieldName} exceeds DoorKing maximum length of ${max} characters (got ${value.length}: ${JSON.stringify(value)}).`
    );
  }
}

export function assertElevatorRef(value: string | number | undefined): void {
  if (value === undefined || value === "") return;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 8) {
    throw new RangeError(`elevatorRefno must be an integer between 1 and 8 (got ${JSON.stringify(value)}).`);
  }
}
