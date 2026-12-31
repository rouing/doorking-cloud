/**
 * @module sdk/entry-systems
 * Entry system listing, statistics, and authoritative gate-binding verification.
 */

import {
  cellString,
  navigateTree,
  readControls,
  readWebDataGrid,
  withPopupPage,
} from './dom-helpers.ts';
import { DkCloudOperationError } from './errors.ts';
import { assertPortalContractVerified, type PortalContract } from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type { EntrySystem, EntrySystemStats, GateBinding } from './types.ts';

const ENTRY_SYSTEM_COLUMNS = [
  'ID',
  'EntrySystemName',
  'ContactName',
  'ContactPhone',
  'SystemPhone',
  'MasterCode',
  'Permission',
  'Status',
  'OwnerName',
] as const;

const ENTRY_SYSTEM_NON_NULL_COLUMNS = [
  'ID',
  'SystemPhone',
  'MasterCode',
  'Permission',
  'Status',
] as const;

/** Lists all entry systems visible to the authenticated DK Cloud account via a forced refresh. */
export async function getEntrySystems(
  session: DoorKingSession,
  options?: { deadlineAt?: number },
): Promise<EntrySystem[]> {
  const page = session.getPage();
  await navigateTree(page, 'EntrySystems', undefined, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  const rows = await readWebDataGrid(page, 'grdEntrySystemList', {
    columns: ENTRY_SYSTEM_COLUMNS,
    nonNullColumns: ENTRY_SYSTEM_NON_NULL_COLUMNS,
    allPages: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return rows.map((r) => ({
    id: cellString(r.ID),
    entrySystemName: cellString(r.EntrySystemName),
    contactName: cellString(r.ContactName),
    contactPhone: cellString(r.ContactPhone),
    systemPhone: cellString(r.SystemPhone),
    masterCode: cellString(r.MasterCode),
    permission: cellString(r.Permission),
    status: cellString(r.Status),
    ownerName: cellString(r.OwnerName),
  }));
}

/** Reads summary counts from `EntrySystemStatistics.aspx` for an entry system. */
export async function getStatistics(
  session: DoorKingSession,
  entrySystemId: string,
): Promise<EntrySystemStats> {
  const url = await session.buildPopupUrl('EntrySystemStatistics.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#txtResidents',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const raw = await readControls(
        popup,
        {
          residents: { id: 'txtResidents', kind: 'value' },
          vendors: { id: 'txtVendors', kind: 'value' },
          entryCodes: { id: 'txtEntryCodes', kind: 'value' },
          directoryCodes: { id: 'txtDirectoryCodes', kind: 'value' },
          assignedDevices: { id: 'txtAssignedDevices', kind: 'value' },
          massEnabled: { id: 'txtMassEnabled', kind: 'value' },
          areaCodes: { id: 'txtAreaCodes', kind: 'value' },
        },
        {
          screen: 'EntrySystemStatistics.aspx',
          deadlineAt: popupDeadlineAt,
          timeoutMs: session.timeoutMs,
        },
      );
      return {
        residents: Number(raw.residents),
        vendors: Number(raw.vendors),
        entryCodes: Number(raw.entryCodes),
        directoryCodes: Number(raw.directoryCodes),
        assignedDevices: Number(raw.assignedDevices),
        massEnabled: Number(raw.massEnabled),
        areaCodes: Number(raw.areaCodes),
      };
    },
    { timeoutMs: session.timeoutMs },
  );
}

/**
 * Verifies that `contract` is fully populated and that `systems` contains an entry system
 * matching `(entrySystemId, wirePhone, masterCode)` whose `status` and `permission` exactly
 * match the contract allowlists.
 *
 * Throws `CLOUD_INCOMPLETE_READ` (`reason: 'portal_contract_unverified'`) while any contract
 * value is unset, or `BINDING_MISMATCH` for binding/status/permission rejections.
 */
export function verifyGateBinding(
  systems: EntrySystem[],
  binding: GateBinding,
  contract: PortalContract,
): EntrySystem {
  const verified = assertPortalContractVerified(contract);
  const target = systems.find((sys) => sys.id === binding.entrySystemId);
  if (!target) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      `Entry system "${binding.entrySystemId}" was not found on this DK Cloud account.`,
      { reason: 'missing_entry_system', entrySystemId: binding.entrySystemId },
    );
  }

  const expectedDigits = binding.wirePhone.replace(/\D/g, '');
  const actualDigits = target.systemPhone.replace(/\D/g, '');
  if (expectedDigits === '' || actualDigits !== expectedDigits) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      'DK Cloud entry system phone number does not match the bound gate.',
      { reason: 'phone_mismatch', entrySystemId: binding.entrySystemId },
    );
  }

  if (target.masterCode.trim() !== binding.masterCode.trim()) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      'DK Cloud entry system master code does not match the bound gate.',
      { reason: 'master_code_mismatch', entrySystemId: binding.entrySystemId },
    );
  }

  const status = target.status.trim();
  if (!verified.acceptedStatuses.includes(status)) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      status === ''
        ? `DK Cloud entry system "${binding.entrySystemId}" has a missing or blank status.`
        : `DK Cloud entry system "${binding.entrySystemId}" has an unaccepted status (${status}).`,
      {
        reason: status === '' ? 'missing_status' : 'unaccepted_status',
        entrySystemId: binding.entrySystemId,
        status: target.status,
      },
    );
  }

  const permission = target.permission.trim();
  if (!verified.acceptedPermissions.includes(permission)) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      permission === ''
        ? `DK Cloud entry system "${binding.entrySystemId}" has a missing or blank permission.`
        : `DK Cloud entry system "${binding.entrySystemId}" has an unaccepted permission (${permission}).`,
      {
        reason: permission === '' ? 'missing_permission' : 'unaccepted_permission',
        entrySystemId: binding.entrySystemId,
        permission: target.permission,
      },
    );
  }

  return target;
}
