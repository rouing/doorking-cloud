/**
 * @module sdk/portal-contract
 * Live-captured DK Cloud portal vocabulary, Send grid row key, and delete confirmation text.
 * Verified per capability so an unset field blocks only the operations that depend on it.
 */

import { DkCloudIncompleteReadError } from './errors.ts';

/** How a `grdSendData` row identifies its entry system (named column or named data key). */
export type SendGridRowKey = { kind: 'column'; name: string } | { kind: 'dataKey'; name: string };

/** Browser `confirm()` dialog expectation for a portal control. */
export type ConfirmDialogContract = { kind: 'dialog'; text: string } | { kind: 'none' };

/**
 * Confirmation expectation for `#chkHolidaysForSecurityLevels`.
 * The live portal invokes a page function (`securityLevelWarning`) that prompts only when
 * switching ON and leaves the checkbox switched on Cancel, so its wording and `onclick` form
 * must be verified before clicking.
 */
export type HolidayToggleContract =
  | ConfirmDialogContract
  | {
      kind: 'function';
      functionName: string;
      /** Exact pattern matched against the `confirm(...)` prompt inside `functionName`. */
      enableConfirmPattern: RegExp;
    };

/** In-page confirmation panel expectation for a card delete button. */
export type DeviceDeletePanelContract =
  | {
      kind: 'panel';
      panelId: string;
      /** Exact normalized text displayed inside the confirmation panel (`<br>` normalized to space). */
      expectedText: string;
      /** Exact ID of the button confirming deletion (e.g. Yes on resident, No on vendor). */
      confirmButtonId: string;
      /** Expected visible `value` label on the confirm submit control (trimmed, case-insensitive). */
      confirmButtonLabel: string;
      cancelButtonId: string;
      /** Expected visible `value` label on the cancel submit control (trimmed, case-insensitive). */
      cancelButtonLabel: string;
    }
  | { kind: 'none' };

/**
 * Per-tab card delete confirmation contract modeling the browser `confirm()` dialog
 * and the optional in-page "Yes" panel as two independent facts.
 */
export interface DeviceDeleteContract {
  /** `null` until captured; `{ kind: 'none' }` when capture proved no dialog opens. */
  confirm: ConfirmDialogContract | null;
  /** `null` until captured; `{ kind: 'none' }` when capture proved no in-page panel opens. */
  panel: DeviceDeletePanelContract | null;
}

/** Narrowed {@link DeviceDeleteContract} with both fields verified. */
export interface VerifiedDeviceDeleteContract {
  confirm: ConfirmDialogContract;
  panel: DeviceDeletePanelContract;
}

/** Exact confirmation prompt text for the resident and vendor owner delete buttons. */
export interface DeleteConfirmTexts {
  resident: string | null;
  vendor: string | null;
}

/** Per-tab card delete confirmation contracts on {@link PortalContract}. */
export interface DeviceDeleteContracts {
  resident: DeviceDeleteContract;
  vendor: DeviceDeleteContract;
}

/** Exact `grdSessionLog` `SessionEvent` strings identifying completed send sessions. */
export interface SendSessionEvents {
  /** Exact `SessionEvent` string for a full send (`sendall=y`). */
  full: string | null;
  /** Exact `SessionEvent` string for a delta send (`sendall=n`). */
  delta: string | null;
}

/**
 * Exact post-write answer expectation for one portal trigger.
 * - `null`: unproven (refuses before any write).
 * - `text !== ''`: `selector` is cleared right before click and MUST match `text` afterward.
 * - `text === ''`: nothing is cleared; any new text in any scanned label fails closed.
 * Compared against `(el.textContent ?? '').replace(/\s+/g, ' ').trim()`.
 */
export interface PostWriteMessageContract {
  selector: string;
  text: string;
}

/** Per-board allowlist for `Relays.aspx` AutoPostBack Tracker checkboxes (click gives no text; `#btnSave` checks `relaysSaved`). */
export interface AllowedTrackerSwitches {
  tracker1: boolean;
  tracker2: boolean;
}

/**
 * Known exact confirmation labels and texts displayed by the portal after writes.
 * `null` means unproven; `text: ''` means the live portal was proven to answer with no new text.
 */
export interface AcceptedSuccessMessages {
  residentSaved: PostWriteMessageContract | null;
  vendorSaved: PostWriteMessageContract | null;
  residentDeviceSaved: PostWriteMessageContract | null;
  vendorDeviceSaved: PostWriteMessageContract | null;
  residentDeviceDeleted: PostWriteMessageContract | null;
  vendorDeviceDeleted: PostWriteMessageContract | null;
  residentDeleted: PostWriteMessageContract | null;
  vendorDeleted: PostWriteMessageContract | null;
  residentSettingsSaved: PostWriteMessageContract | null;
  systemInfoSaved: PostWriteMessageContract | null;
  systemTrackerToggleSaved: PostWriteMessageContract | null;
  systemSensitiveFieldsSaved: PostWriteMessageContract | null;
  holdOpenSaved: PostWriteMessageContract | null;
  securityLevelSaved: PostWriteMessageContract | null;
  antiPassBackSaved: PostWriteMessageContract | null;
  scheduledTransfersSaved: PostWriteMessageContract | null;
  relaysSaved: PostWriteMessageContract | null;
  relayControlApplied: PostWriteMessageContract | null;
  deviceAssociationsSaved: PostWriteMessageContract | null;
  facilityCodesSaved: PostWriteMessageContract | null;
  holidayToggleSaved: PostWriteMessageContract | null;
  holidayScheduleSaved: PostWriteMessageContract | null;
  systemMessageSaved: PostWriteMessageContract | null;
  relayElevatorSaved: PostWriteMessageContract | null;
  elevatorReferencesSaved: PostWriteMessageContract | null;
  preferencesSaved: PostWriteMessageContract | null;
}

/** Key identifying an action/screen post-write message contract entry. */
export type WriteAnswerKey = keyof AcceptedSuccessMessages;

/**
 * Contract values captured from the live DK Cloud portal.
 * Each capability helper throws `CLOUD_INCOMPLETE_READ` (`reason: 'portal_contract_unverified'`)
 * only when the field(s) it requires are unset or empty.
 */
export interface PortalContract {
  /** Exact `Permission` cell values authorized for writes (captured live). */
  acceptedPermissions: readonly string[];
  /** Exact `Status` cell values authorized for writes (captured live). */
  acceptedStatuses: readonly string[];
  /** `grdSendData` row key identifying an entry system. */
  sendGridRowKey: SendGridRowKey | null;
  /** Exact `SessionEvent` values proving a row belongs to a full or delta send. */
  sendSessionEvents: SendSessionEvents;
  /** Exact `confirm(...)` text for resident and vendor owner delete buttons. */
  deleteConfirmTexts: DeleteConfirmTexts;
  /** Independent dialog and in-page "Yes" panel contracts for card deletes per tab. */
  deviceDeletes: DeviceDeleteContracts;
  /** Confirmation expectation for toggling `#chkHolidaysForSecurityLevels`. */
  holidayToggleConfirm: HolidayToggleContract | null;
  /** Per-board allowlist for `Relays.aspx` Tracker expansion board switches. */
  allowedTrackerSwitches: AllowedTrackerSwitches;
  /** Exact post-write success messages per screen/action (colour/class never decides). */
  acceptedSuccessMessages: AcceptedSuccessMessages;
}

/**
 * Production portal contract populated from the live read-only captures.
 *
 * Confirmed live:
 * - `grdSendData` and `grdSessionLog` return `get_dataKey()` as `array[1]:string`.
 * - `grdSessionLog` `SessionStatus` is `Succeeded` (confirmed on all 6 captured sessions).
 * - Full send logs `SessionEvent` `'Send All Data'` with multi-line `SessionLog` ending in
 *   `Session Complete: Success(...)`. The Send page receipt (`#hdnDataCommSessionID`, 7 digits)
 *   is distinct from `grdSessionLog` `SessionID` (`NN-NN-NNN`) and is never compared against it.
 * - Card delete buttons (`tc_tpResidents_btn_Resident_DeviceDelete` / `tc_tpVendors_btn_Vendor_DeviceDelete`)
 *   are submit inputs without `onclick` and with no card `confirm(...)` question in the page scripts.
 *
 * Confirmed by live resident and vendor write tests (portal only, nothing sent):
 * - Resident save/card add answer `Resident Saved`; vendor save/card add answer `Vendor Saved`
 *   (rendered in the error colour). The vendor label gets its old text back from the server with every
 *   later postback, even when nothing is saved (verified 2027-01-01), so there the message is necessary
 *   but no proof; the fresh list and form read after each step is.
 * - Resident card delete opens `tc_tpResidents_pnlResidentDeviceDeleteNonEnabled` (Yes/Cancel).
 * - Vendor card delete opens `tc_tpVendors_pnlVendorDeviceDelete` (Yes/No/Cancel); we always click
 *   `No` (`tc_tpVendors_btnVendorDeviceDeleteNo`) so deleted cards do not stay enabled.
 * - Owner delete and card delete produce no new message text (`''`).
 *
 * Confirmed by live write tests (portal only, nothing sent, verified 2027-01-01):
 * - `SysMsg.aspx` (`#lblMsg`), `Relays.aspx` (`#lblMsg`, including Tracker 2 board toggle + Save),
 *   `SysInfo` (`#lblSysInfoMsg`, non-sensitive fields including Master Tracker toggle in both directions),
 *   `Security` (`#lblSecurityLevelMsg`), `HolidaySchedule.aspx` (`#lblMsg`), and `HoldOpen` (`#lblHoldOpenMsg`,
 *   `<br>` between sentences normalizes to no space in `textContent`). Popups stay open after Save.
 *
 * Still unset (fail closed before the first portal write or send for operations requiring them):
 * - `systemSensitiveFieldsSaved`, `residentSettingsSaved`, `antiPassBackSaved`,
 *   `scheduledTransfersSaved`, `relayControlApplied`, `deviceAssociationsSaved`, `facilityCodesSaved`,
 *   `holidayToggleSaved`, `relayElevatorSaved`, `elevatorReferencesSaved`, `preferencesSaved`.
 * - `allowedTrackerSwitches.tracker1` (`false`).
 * - `sendSessionEvents.delta`: only full sends (`Send All Data`) were observed live.
 */
export const PRODUCTION_PORTAL_CONTRACT: PortalContract = {
  acceptedPermissions: ['use'],
  acceptedStatuses: [''],
  sendGridRowKey: { kind: 'dataKey', name: 'EntrySystemID' },
  sendSessionEvents: {
    full: 'Send All Data',
    delta: null,
  },
  deleteConfirmTexts: {
    resident: 'Are you sure?',
    vendor: 'Are you sure?',
  },
  deviceDeletes: {
    resident: {
      confirm: { kind: 'none' },
      panel: {
        kind: 'panel',
        panelId: 'tc_tpResidents_pnlResidentDeviceDeleteNonEnabled',
        expectedText: 'Are you sure you want to delete this device?',
        confirmButtonId: 'tc_tpResidents_btnNonEnabledDeviceDelete_Yes',
        confirmButtonLabel: 'YES',
        cancelButtonId: 'tc_tpResidents_btnNonEnabledDeviceDelete_Cancel',
        cancelButtonLabel: 'CANCEL',
      },
    },
    vendor: {
      confirm: { kind: 'none' },
      panel: {
        kind: 'panel',
        panelId: 'tc_tpVendors_pnlVendorDeviceDelete',
        expectedText:
          "After deleting this entry, do you want to return the device back to the enabled list? Yes - this device number will stay enabled. No - this device number will also be removed from the enabled list. Cancel - do nothing, don't delete this entry.",
        confirmButtonId: 'tc_tpVendors_btnVendorDeviceDeleteNo',
        confirmButtonLabel: 'No',
        cancelButtonId: 'tc_tpVendors_btnVendorDeviceDeleteCancel',
        cancelButtonLabel: 'Cancel',
      },
    },
  },
  holidayToggleConfirm: {
    kind: 'function',
    functionName: 'securityLevelWarning',
    enableConfirmPattern:
      /^Enabling Holidays for Security Levels will make\nTZ\d the Holiday schedule on All Security Levels\.\nAre you sure\?$/,
  },
  allowedTrackerSwitches: {
    tracker1: false,
    tracker2: true,
  },
  acceptedSuccessMessages: {
    residentSaved: { selector: '#tc_tpResidents_lblResidentsMsg', text: 'Resident Saved' },
    vendorSaved: { selector: '#tc_tpVendors_lblVendorsMsg', text: 'Vendor Saved' },
    residentDeviceSaved: { selector: '#tc_tpResidents_lblResidentsMsg', text: 'Resident Saved' },
    vendorDeviceSaved: { selector: '#tc_tpVendors_lblVendorsMsg', text: 'Vendor Saved' },
    residentDeviceDeleted: { selector: '#tc_tpResidents_lblResidentsMsg', text: '' },
    vendorDeviceDeleted: { selector: '#tc_tpVendors_lblVendorsMsg', text: '' },
    residentDeleted: { selector: '#tc_tpResidents_lblResidentsMsg', text: '' },
    vendorDeleted: { selector: '#tc_tpVendors_lblVendorsMsg', text: '' },
    residentSettingsSaved: null,
    systemInfoSaved: { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
    systemTrackerToggleSaved: { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
    systemSensitiveFieldsSaved: null,
    holdOpenSaved: {
      selector: '#lblHoldOpenMsg',
      text: "Hold Open Information Saved to Cloud Database.Use the 'Snd Data' button above to send to Entry System.",
    },
    securityLevelSaved: {
      selector: '#lblSecurityLevelMsg',
      text: 'Security Level Information Saved',
    },
    antiPassBackSaved: null,
    scheduledTransfersSaved: null,
    relaysSaved: { selector: '#lblMsg', text: 'Relays Saved' },
    relayControlApplied: null,
    deviceAssociationsSaved: null,
    facilityCodesSaved: null,
    holidayToggleSaved: null,
    holidayScheduleSaved: { selector: '#lblMsg', text: 'Holidays Saved' },
    systemMessageSaved: { selector: '#lblMsg', text: 'System Messages Saved' },
    relayElevatorSaved: null,
    elevatorReferencesSaved: null,
    preferencesSaved: null,
  },
};

function isValidConfirm(confirm: ConfirmDialogContract | null): confirm is ConfirmDialogContract {
  return confirm !== null && (confirm.kind === 'none' || confirm.text.trim() !== '');
}

function isValidPanel(panel: DeviceDeletePanelContract | null): panel is DeviceDeletePanelContract {
  return (
    panel !== null &&
    (panel.kind === 'none' ||
      (panel.panelId.trim() !== '' &&
        panel.expectedText.trim() !== '' &&
        panel.confirmButtonId.trim() !== '' &&
        panel.confirmButtonLabel.trim() !== '' &&
        panel.cancelButtonId.trim() !== '' &&
        panel.cancelButtonLabel.trim() !== ''))
  );
}

function verifyDeviceDeleteContract(
  label: string,
  entry: DeviceDeleteContract,
  missing: string[],
): VerifiedDeviceDeleteContract | null {
  const { confirm, panel } = entry;
  const confirmValid = isValidConfirm(confirm);
  if (!confirmValid) {
    missing.push(`${label}.confirm`);
  }
  const panelValid = isValidPanel(panel);
  if (!panelValid) {
    missing.push(`${label}.panel`);
  }
  if (!confirmValid || !panelValid) {
    return null;
  }
  return { confirm, panel };
}

function throwUnverified(missing: string[]): never {
  throw new DkCloudIncompleteReadError(
    `Portal contract is unverified (missing: ${missing.join(', ')}).`,
    { reason: 'portal_contract_unverified', missing },
  );
}

/** Verifies only the entry-system permission and status allowlists needed by `verifyGateBinding`. */
export function assertEntrySystemContract(contract: PortalContract): {
  acceptedPermissions: readonly string[];
  acceptedStatuses: readonly string[];
} {
  const missing: string[] = [];
  if (contract.acceptedPermissions.length === 0) {
    missing.push('acceptedPermissions');
  }
  if (contract.acceptedStatuses.length === 0) {
    missing.push('acceptedStatuses');
  }
  if (missing.length > 0) {
    throwUnverified(missing);
  }
  return {
    acceptedPermissions: contract.acceptedPermissions,
    acceptedStatuses: contract.acceptedStatuses,
  };
}

/** Verifies only the `grdSendData` row key contract needed by `sendData`. */
export function assertSendGridContract(contract: PortalContract): SendGridRowKey {
  if (contract.sendGridRowKey === null || contract.sendGridRowKey.name.trim() === '') {
    throwUnverified(['sendGridRowKey']);
  }
  return contract.sendGridRowKey;
}

/** Verifies only the `grdSessionLog` `SessionEvent` string for a `'full'` or `'delta'` send. */
export function assertSendSessionEventContract(
  contract: PortalContract,
  mode: 'full' | 'delta',
): string {
  const event = contract.sendSessionEvents[mode];
  if (event === null || event.trim() === '') {
    throwUnverified([`sendSessionEvents.${mode}`]);
  }
  return event;
}

/** Verifies only the owner delete confirmation text for `tab`. */
export function assertDeleteConfirmContract(
  contract: PortalContract,
  tab: 'resident' | 'vendor',
): string {
  const text = contract.deleteConfirmTexts[tab];
  if (text === null || text.trim() === '') {
    throwUnverified([`deleteConfirmTexts.${tab}`]);
  }
  return text;
}

/** Verifies only the card/device delete contract for `tab`. */
export function assertDeviceDeleteContract(
  contract: PortalContract,
  tab: 'resident' | 'vendor',
): VerifiedDeviceDeleteContract {
  const missing: string[] = [];
  const verified = verifyDeviceDeleteContract(
    `deviceDeletes.${tab}`,
    contract.deviceDeletes[tab],
    missing,
  );
  if (verified === null) {
    throwUnverified(missing);
  }
  return verified;
}

/** Verifies only the holiday toggle confirmation contract. */
export function assertHolidayToggleContract(contract: PortalContract): HolidayToggleContract {
  const { holidayToggleConfirm } = contract;
  if (holidayToggleConfirm === null) {
    throwUnverified(['holidayToggleConfirm']);
  }
  if (holidayToggleConfirm.kind === 'function') {
    if (holidayToggleConfirm.functionName.trim() === '') {
      throwUnverified(['holidayToggleConfirm']);
    }
    return holidayToggleConfirm;
  }
  if (!isValidConfirm(holidayToggleConfirm)) {
    throwUnverified(['holidayToggleConfirm']);
  }
  return holidayToggleConfirm;
}

/** Verifies that switching `board` on `Relays.aspx` is allowed by `contract.allowedTrackerSwitches`. */
export function assertTrackerSwitchContract(
  contract: PortalContract,
  board: 'tracker1' | 'tracker2',
): void {
  if (!contract.allowedTrackerSwitches[board]) {
    throwUnverified([`allowedTrackerSwitches.${board}`]);
  }
}

/**
 * Resolves the contracted post-write message label and text for `key`.
 * `text: ''` means proven empty and allowed; `null` (or blank `selector`) means unproven and refuses before any write.
 */
export function assertSuccessMessageContract(
  contract: PortalContract,
  key: WriteAnswerKey,
): PostWriteMessageContract {
  const value = contract.acceptedSuccessMessages[key];
  if (value === null || value.selector.trim() === '') {
    throwUnverified([`acceptedSuccessMessages.${key}`]);
  }
  return {
    selector: value.selector.trim(),
    text: value.text.replace(/\s+/g, ' ').trim(),
  };
}
