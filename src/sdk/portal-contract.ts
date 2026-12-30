/**
 * @module sdk/portal-contract
 * Live-captured DK Cloud portal vocabulary, Send grid row key, and delete confirmation text.
 * Production values remain unset until captured read-only from the live portal (P-0).
 */

import { DkCloudIncompleteReadError } from './errors.ts';

/** How a `grdSendData` row identifies its entry system (named column or named data key). */
export type SendGridRowKey = { kind: 'column'; name: string } | { kind: 'dataKey'; name: string };

/** Browser `confirm()` dialog expectation for a portal control. */
export type ConfirmDialogContract = { kind: 'dialog'; text: string } | { kind: 'none' };

/** In-page "Yes" confirmation panel expectation for a card delete button. */
export type DeviceDeletePanelContract = { kind: 'button'; id: string } | { kind: 'none' };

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

/**
 * Contract values captured from the live DK Cloud portal.
 * While any field is unset or empty, {@link assertPortalContractVerified} and
 * `verifyGateBinding` throw `CLOUD_INCOMPLETE_READ` with reason `portal_contract_unverified`.
 */
export interface PortalContract {
  /** Exact `Permission` cell values authorized for writes (captured live). */
  acceptedPermissions: readonly string[];
  /** Exact `Status` cell values authorized for writes (captured live). */
  acceptedStatuses: readonly string[];
  /** `grdSendData` row key identifying an entry system. */
  sendGridRowKey: SendGridRowKey | null;
  /** Exact `confirm(...)` text for resident and vendor owner delete buttons. */
  deleteConfirmTexts: DeleteConfirmTexts;
  /** Independent dialog and in-page "Yes" panel contracts for card deletes per tab. */
  deviceDeletes: DeviceDeleteContracts;
  /** Browser `confirm()` expectation for toggling `#chkHolidaysForSecurityLevels`. */
  holidayToggleConfirm: ConfirmDialogContract | null;
}

/** Narrowed {@link PortalContract} with every required field populated. */
export interface VerifiedPortalContract {
  acceptedPermissions: readonly string[];
  acceptedStatuses: readonly string[];
  sendGridRowKey: SendGridRowKey;
  deleteConfirmTexts: {
    resident: string;
    vendor: string;
  };
  deviceDeletes: {
    resident: VerifiedDeviceDeleteContract;
    vendor: VerifiedDeviceDeleteContract;
  };
  holidayToggleConfirm: ConfirmDialogContract;
}

/**
 * Production portal contract. Remains unset until live read-only capture (P-0)
 * populates the exact values.
 */
export const PRODUCTION_PORTAL_CONTRACT: PortalContract = {
  acceptedPermissions: [],
  acceptedStatuses: [],
  sendGridRowKey: null,
  deleteConfirmTexts: {
    resident: null,
    vendor: null,
  },
  deviceDeletes: {
    resident: { confirm: null, panel: null },
    vendor: { confirm: null, panel: null },
  },
  holidayToggleConfirm: null,
};

function isValidConfirm(confirm: ConfirmDialogContract | null): confirm is ConfirmDialogContract {
  return confirm !== null && (confirm.kind === 'none' || confirm.text.trim() !== '');
}

function isValidPanel(panel: DeviceDeletePanelContract | null): panel is DeviceDeletePanelContract {
  return panel !== null && (panel.kind === 'none' || panel.id.trim() !== '');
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

/**
 * Throws {@link DkCloudIncompleteReadError} (`reason: 'portal_contract_unverified'`)
 * naming every unset field in `contract`. Returns a narrowed {@link VerifiedPortalContract}.
 */
export function assertPortalContractVerified(contract: PortalContract): VerifiedPortalContract {
  const missing: string[] = [];
  if (contract.acceptedPermissions.length === 0) {
    missing.push('acceptedPermissions');
  }
  if (contract.acceptedStatuses.length === 0) {
    missing.push('acceptedStatuses');
  }
  if (contract.sendGridRowKey === null || contract.sendGridRowKey.name.trim() === '') {
    missing.push('sendGridRowKey');
  }
  const { resident, vendor } = contract.deleteConfirmTexts;
  if (resident === null || resident.trim() === '') {
    missing.push('deleteConfirmTexts.resident');
  }
  if (vendor === null || vendor.trim() === '') {
    missing.push('deleteConfirmTexts.vendor');
  }
  const residentDevice = verifyDeviceDeleteContract(
    'deviceDeletes.resident',
    contract.deviceDeletes.resident,
    missing,
  );
  const vendorDevice = verifyDeviceDeleteContract(
    'deviceDeletes.vendor',
    contract.deviceDeletes.vendor,
    missing,
  );
  const { holidayToggleConfirm } = contract;
  const holidayConfirmValid = isValidConfirm(holidayToggleConfirm);
  if (!holidayConfirmValid) {
    missing.push('holidayToggleConfirm');
  }
  if (
    missing.length > 0 ||
    contract.sendGridRowKey === null ||
    resident === null ||
    vendor === null ||
    residentDevice === null ||
    vendorDevice === null ||
    !holidayConfirmValid
  ) {
    throw new DkCloudIncompleteReadError(
      `Portal contract is unverified (missing: ${missing.join(', ')}).`,
      { reason: 'portal_contract_unverified', missing },
    );
  }
  return {
    acceptedPermissions: contract.acceptedPermissions,
    acceptedStatuses: contract.acceptedStatuses,
    sendGridRowKey: contract.sendGridRowKey,
    deleteConfirmTexts: {
      resident,
      vendor,
    },
    deviceDeletes: {
      resident: residentDevice,
      vendor: vendorDevice,
    },
    holidayToggleConfirm,
  };
}
