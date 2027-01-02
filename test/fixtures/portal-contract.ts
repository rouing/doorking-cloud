/**
 * @module test/fixtures/portal-contract
 * Synthetic {@link PortalContract} matching the local mock portal for tests.
 */

import type { PortalContract } from '../../src/sdk/portal-contract.ts';

/** Synthetic contract matching `test/fixtures/mock-portal.ts`. Never use in production. */
export const SYNTHETIC_PORTAL_CONTRACT: PortalContract = {
  acceptedPermissions: ['Full Access'],
  acceptedStatuses: ['Active'],
  sendGridRowKey: { kind: 'dataKey', name: 'EntrySystemID' },
  sendSessionEvents: {
    full: 'Send All Data',
    delta: 'Send Data',
  },
  deleteConfirmTexts: {
    resident: 'Delete resident?',
    vendor: 'Delete vendor?',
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
    tracker1: true,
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
    residentSettingsSaved: { selector: '#lblMsg', text: '' },
    systemInfoSaved: { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
    systemTrackerToggleSaved: { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
    systemSensitiveFieldsSaved: { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
    holdOpenSaved: {
      selector: '#lblHoldOpenMsg',
      text: "Hold Open Information Saved to Cloud Database.Use the 'Snd Data' button above to send to Entry System.",
    },
    securityLevelSaved: {
      selector: '#lblSecurityLevelMsg',
      text: 'Security Level Information Saved',
    },
    antiPassBackSaved: { selector: '#lblMsg', text: '' },
    scheduledTransfersSaved: { selector: '#lblMsg', text: '' },
    relaysSaved: { selector: '#lblMsg', text: 'Relays Saved' },
    relayControlApplied: { selector: '#lblMsg', text: '' },
    deviceAssociationsSaved: { selector: '#lblMsg', text: '' },
    facilityCodesSaved: { selector: '#lblMsg', text: '' },
    holidayToggleSaved: { selector: '#lblMsg', text: '' },
    holidayScheduleSaved: { selector: '#lblMsg', text: 'Holidays Saved' },
    systemMessageSaved: { selector: '#lblMsg', text: 'System Messages Saved' },
    relayElevatorSaved: { selector: '#lblMsg', text: '' },
    elevatorReferencesSaved: { selector: '#lblMsg', text: '' },
    preferencesSaved: { selector: '#lblMsg', text: '' },
  },
};
