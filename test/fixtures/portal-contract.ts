/**
 * @module test/fixtures/portal-contract
 * Synthetic {@link PortalContract} matching the local mock portal for tests.
 */

import type { PortalContract } from '../../src/sdk/portal-contract.ts';

/** Synthetic contract matching `test/fixtures/mock-portal.ts`. Never use in production. */
export const SYNTHETIC_PORTAL_CONTRACT: PortalContract = {
  acceptedPermissions: ['Full Access'],
  acceptedStatuses: ['Active'],
  sendGridRowKey: { kind: 'column', name: 'EntrySystemID' },
  deleteConfirmTexts: {
    resident: 'Delete resident?',
    vendor: 'Delete vendor?',
  },
  deviceDeletes: {
    resident: {
      confirm: { kind: 'dialog', text: 'Delete device?' },
      panel: { kind: 'button', id: 'tc_tpResidents_btnNonEnabledDeviceDelete_Yes' },
    },
    vendor: {
      confirm: { kind: 'dialog', text: 'Delete vendor device?' },
      panel: { kind: 'button', id: 'tc_tpVendors_btnNonEnabledDeviceDelete_Yes' },
    },
  },
  holidayToggleConfirm: {
    kind: 'dialog',
    text: 'Convert TZ4 to holidays?',
  },
};
