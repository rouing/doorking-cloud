/**
 * @module sdk/entry-systems
 * Entry system listing, statistics, and authoritative gate-binding verification.
 */

import {
  cellString,
  readControls,
  readWebDataGrid,
  reloadEntrySystemsPage,
  withPopupPage,
} from './dom-helpers.ts';
import { DkCloudIncompleteReadError, DkCloudOperationError } from './errors.ts';
import { assertEntrySystemContract, type PortalContract } from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type { DiscoverEntrySystem, EntrySystem, EntrySystemStats, GateBinding } from './types.ts';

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

/** Lists all entry systems visible to the authenticated DK Cloud account via a fresh GET reload. */
export async function getEntrySystems(
  session: DoorKingSession,
  options?: { deadlineAt?: number },
): Promise<EntrySystem[]> {
  const page = session.getPage();
  await reloadEntrySystemsPage(page, session.baseUrl, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  const rows = await readWebDataGrid(page, 'grdEntrySystemList', {
    columns: ENTRY_SYSTEM_COLUMNS,
    nonNullColumns: ENTRY_SYSTEM_NON_NULL_COLUMNS,
    allPages: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return rows.map((r) => {
    if (typeof r.Permission !== 'string' || typeof r.Status !== 'string') {
      throw new DkCloudIncompleteReadError(
        'grdEntrySystemList Permission and Status cells must be strings.',
        {
          gridId: 'grdEntrySystemList',
          reason: 'invalid_cell_type',
        },
      );
    }
    return {
      id: cellString(r.ID),
      entrySystemName: cellString(r.EntrySystemName),
      contactName: cellString(r.ContactName),
      contactPhone: cellString(r.ContactPhone),
      systemPhone: cellString(r.SystemPhone),
      masterCode: cellString(r.MasterCode),
      permission: r.Permission,
      status: r.Status,
      ownerName: cellString(r.OwnerName),
    };
  });
}

/** Reads summary counts from `EntrySystemStatistics.aspx` for an entry system. */
export async function getStatistics(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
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
      const parseCount = (fieldName: string, value: string): number => {
        const trimmed = value.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new DkCloudIncompleteReadError(
            `EntrySystemStatistics.aspx field "${fieldName}" was not a valid non-negative integer.`,
            { screen: 'EntrySystemStatistics.aspx', fieldName, reason: 'invalid_statistics_count' },
          );
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed)) {
          throw new DkCloudIncompleteReadError(
            `EntrySystemStatistics.aspx field "${fieldName}" exceeded safe integer range.`,
            { screen: 'EntrySystemStatistics.aspx', fieldName, reason: 'invalid_statistics_count' },
          );
        }
        return parsed;
      };
      return {
        residents: parseCount('txtResidents', raw.residents),
        vendors: parseCount('txtVendors', raw.vendors),
        entryCodes: parseCount('txtEntryCodes', raw.entryCodes),
        directoryCodes: parseCount('txtDirectoryCodes', raw.directoryCodes),
        assignedDevices: parseCount('txtAssignedDevices', raw.assignedDevices),
        massEnabled: parseCount('txtMassEnabled', raw.massEnabled),
        areaCodes: parseCount('txtAreaCodes', raw.areaCodes),
      };
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Reason why an entry system cannot be used according to the portal contract. */
export type EntrySystemUnusableReason = 'permission' | 'status';

/** Sidecar usability decision computed from the verified portal contract. */
export interface EntrySystemAccessResult {
  usable: boolean;
  unusableReason: EntrySystemUnusableReason | null;
}

/**
 * Evaluates whether an entry system's `status` and `permission` match the verified
 * allowlists in `contract`. Shared by both `discoverEntrySystems` and `verifyGateBinding`.
 */
export function evaluateEntrySystemAccess(
  target: Pick<EntrySystem, 'status' | 'permission'>,
  contract: PortalContract,
): EntrySystemAccessResult {
  const verified = assertEntrySystemContract(contract);
  if (typeof target.status !== 'string' || !verified.acceptedStatuses.includes(target.status)) {
    return { usable: false, unusableReason: 'status' };
  }
  if (
    typeof target.permission !== 'string' ||
    !verified.acceptedPermissions.includes(target.permission)
  ) {
    return { usable: false, unusableReason: 'permission' };
  }
  return { usable: true, unusableReason: null };
}

/** Lists entry systems on `session` and annotates each with the contract's usability verdict. */
export async function discoverEntrySystems(
  session: DoorKingSession,
): Promise<DiscoverEntrySystem[]> {
  const systems = await getEntrySystems(session);
  return systems.map((system) => ({
    id: system.id,
    entrySystemName: system.entrySystemName,
    systemPhone: system.systemPhone,
    masterCode: system.masterCode,
    permission: system.permission,
    status: system.status,
    ...evaluateEntrySystemAccess(system, session.contract),
  }));
}

/**
 * Verifies that the entry-system allowlists in `contract` are populated and that `systems`
 * contains an entry system matching `(entrySystemId, wirePhone, masterCode)` whose `status`
 * and `permission` exactly match those allowlists.
 *
 * Throws `CLOUD_INCOMPLETE_READ` (`reason: 'portal_contract_unverified'`) while the
 * permission/status allowlists are unset, or `BINDING_MISMATCH` for binding/status/permission rejections.
 */
export function verifyGateBinding(
  systems: EntrySystem[],
  binding: GateBinding,
  contract: PortalContract,
): EntrySystem {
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

  const access = evaluateEntrySystemAccess(target, contract);
  if (!access.usable) {
    if (access.unusableReason === 'status') {
      const isBlank = typeof target.status !== 'string' || target.status.trim() === '';
      throw new DkCloudOperationError(
        'BINDING_MISMATCH',
        isBlank
          ? `DK Cloud entry system "${binding.entrySystemId}" has a missing or blank status.`
          : `DK Cloud entry system "${binding.entrySystemId}" has an unaccepted status (${target.status}).`,
        {
          reason: isBlank ? 'missing_status' : 'unaccepted_status',
          entrySystemId: binding.entrySystemId,
          status: target.status,
        },
      );
    }
    const isBlank = typeof target.permission !== 'string' || target.permission.trim() === '';
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      isBlank
        ? `DK Cloud entry system "${binding.entrySystemId}" has a missing or blank permission.`
        : `DK Cloud entry system "${binding.entrySystemId}" has an unaccepted permission (${target.permission}).`,
      {
        reason: isBlank ? 'missing_permission' : 'unaccepted_permission',
        entrySystemId: binding.entrySystemId,
        permission: target.permission,
      },
    );
  }

  return target;
}
