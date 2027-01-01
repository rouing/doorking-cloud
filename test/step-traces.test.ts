/**
 * @module test/step-traces
 * AA-14 deterministic trace recorder and regression test reading compact cases from
 * `test/fixtures/step-traces.json` (via `step-trace-format.ts`), executing each case's
 * `before`, `owners`, and `steps` against the mock portal via `executeApplyPlan`, and
 * verifying or updating only `after` and `afterCardNotes`.
 * Run with `UPDATE_STEP_TRACES=1` to regenerate recorded `after` and notes in place.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Browser } from 'playwright-core';
import {
  executeApplyPlan,
  normalizeDirectoryCodeKey,
  readCardNotes,
  readFullProjection,
} from '../src/sdk/transfer.ts';
import type {
  CardNotesOwnerResult,
  CloudStep,
  PlannedOwnerBefore,
  PortalProjection,
} from '../src/sdk/types.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalState,
} from './fixtures/mock-portal.ts';
import {
  REMOVED,
  applyDiff,
  compactTrace,
  diffObjects,
  expandTrace,
  type CompactTraceCase,
  type CompactTraceFile,
} from './fixtures/step-trace-format.ts';

const FIXED_TIMESTAMP = '2026-12-30T00:00:00.000Z';
const BINDING = {
  entrySystemId: '10001',
  wirePhone: '5550100',
  masterCode: '1234',
};
const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FIXTURE_PATH = path.join(FIXTURES_DIR, 'step-traces.json');

const ALL_STEP_KINDS: ReadonlyArray<CloudStep['kind']> = [
  'delete_resident',
  'delete_vendor',
  'add_resident',
  'add_vendor',
  'update_resident',
  'update_vendor',
  'delete_device',
  'add_device',
  'update_system_info',
  'update_relays',
  'update_hold_open',
  'update_security_level',
  'update_anti_pass_back',
  'update_facility_codes',
  'update_holidays',
  'update_system_message',
  'update_relay_elevator',
  'update_elevator_references',
];

type TraceFile = CompactTraceFile<
  PortalProjection,
  PlannedOwnerBefore,
  CloudStep,
  CardNotesOwnerResult
>;
type TraceCase = CompactTraceCase<PlannedOwnerBefore, CloudStep, CardNotesOwnerResult>;

function normalizeProjection(projection: PortalProjection): PortalProjection {
  return { ...projection, fetchedAt: FIXED_TIMESTAMP };
}

function stripHiddenRelaysForComparison(
  projection: PortalProjection,
  relayControlsFollowTracker: boolean,
): PortalProjection {
  if (
    !relayControlsFollowTracker ||
    (projection.systemInfo.trackerEnabled &&
      projection.relaysConfig.tracker1Enabled &&
      projection.relaysConfig.tracker2Enabled)
  ) {
    return projection;
  }
  const keepRelay = (idx: number): boolean => {
    if (idx <= 2) {
      return true;
    }
    if (!projection.systemInfo.trackerEnabled) {
      return false;
    }
    if (idx >= 3 && idx <= 10) {
      return projection.relaysConfig.tracker2Enabled;
    }
    if (idx >= 11 && idx <= 18) {
      return projection.relaysConfig.tracker1Enabled;
    }
    return false;
  };
  const filterBoolMap = (map: Record<number, boolean>): Record<number, boolean> =>
    Object.fromEntries(Object.entries(map).filter(([k]) => keepRelay(Number(k))));
  return {
    ...projection,
    holdOpen: projection.holdOpen.map((s) => ({ ...s, relays: filterBoolMap(s.relays) })),
    securityLevels: Object.fromEntries(
      Object.entries(projection.securityLevels).map(([k, v]) => [
        k,
        { ...v, relays: filterBoolMap(v.relays) },
      ]),
    ),
    antiPassBack: {
      ...projection.antiPassBack,
      relaysIn: filterBoolMap(projection.antiPassBack.relaysIn),
      relaysOut: filterBoolMap(projection.antiPassBack.relaysOut),
    },
    relayElevator: {
      matrix: Object.fromEntries(
        Object.entries(projection.relayElevator.matrix).filter(([k]) => keepRelay(Number(k))),
      ),
    },
  };
}

function lookupSeededCardNote(
  beforeCardNotes: readonly CardNotesOwnerResult[] | undefined,
  tab: 'resident' | 'vendor',
  directoryCode: string,
  device: string,
  fallback: string | null,
): string {
  const normCode = normalizeDirectoryCodeKey(directoryCode);
  const owner = beforeCardNotes?.find(
    (entry) => entry.tab === tab && normalizeDirectoryCodeKey(entry.directoryCode) === normCode,
  );
  const matched = owner?.cards.find((card) => card.device === device);
  return matched?.notes ?? fallback ?? '';
}

function applyPlanBeforeToMock(
  state: MockPortalState,
  before: PortalProjection,
  options: {
    trackerOffClearsChildren: boolean;
    hiddenTracker1Enabled?: boolean;
    hiddenTracker2Enabled?: boolean;
    relayControlsFollowTracker?: boolean;
    beforeCardNotes?: readonly CardNotesOwnerResult[];
  },
): void {
  const { beforeCardNotes } = options;
  state.seedSysInfo = structuredClone(before.systemInfo);
  state.digitsInDirCode = before.systemInfo.digitsInDirCode;
  state.trackerEnabled = before.systemInfo.trackerEnabled;
  state.tracker1Enabled =
    !before.systemInfo.trackerEnabled && options.hiddenTracker1Enabled !== undefined
      ? options.hiddenTracker1Enabled
      : before.relaysConfig.tracker1Enabled;
  state.tracker2Enabled =
    !before.systemInfo.trackerEnabled && options.hiddenTracker2Enabled !== undefined
      ? options.hiddenTracker2Enabled
      : before.relaysConfig.tracker2Enabled;
  state.trackerOffClearsChildren = options.trackerOffClearsChildren;
  state.relayControlsFollowTracker = Boolean(options.relayControlsFollowTracker);
  state.requireSecurityLevel = true;
  state.relays = Object.fromEntries(
    before.relaysConfig.relays.map((r) => [
      r.index,
      { header: r.header, holdOpen: r.holdOpen, description: r.description, time: r.time },
    ]),
  );
  state.holdOpenSlots = structuredClone(before.holdOpen);
  state.holdOpenBeginTime = undefined;
  state.holdOpenEndTime = undefined;
  state.seedSecurityFull = true;
  state.securityLevels = Object.fromEntries(
    Object.entries(before.securityLevels).map(([key, rec]) => [
      key,
      {
        description: rec.description,
        beginTime: rec.beginTime,
        endTime: rec.endTime,
        days: { ...rec.days },
        relay0: Boolean(rec.relays['0']),
        relays: { ...rec.relays },
        floors: structuredClone(rec.floors),
      },
    ]),
  );
  state.seedApb = structuredClone(before.antiPassBack);
  state.seedFacilityCodes = structuredClone(before.facilityCodes);
  state.facilityCodesEnabled = before.facilityCodes.enabled;
  state.seedHolidaysFull = true;
  state.holidaysForSecurityLevels = before.holidays.holidaysForSecurityLevels;
  state.holidays = structuredClone(before.holidays.holidays);
  state.sysMsgSeparatePanels = true;
  state.sysMsgMode = before.systemMessage.mode;
  state.singleLineMessage = before.systemMessage.singleLineMessage;
  state.singleLineInstructions = before.systemMessage.singleLineInstructions;
  state.eightLineMessages = [...before.systemMessage.eightLineMessages];
  state.eightLineInstructions = [...before.systemMessage.eightLineInstructions];
  state.seedRelayElevator = structuredClone(before.relayElevator);
  state.seedElevatorRefs = structuredClone(before.elevatorReferences);

  // Assign unique portal row IDs (synthetic fixtures may reuse placeholder IDs like "res-1").
  state.residentRows = before.residents.map((r, rIdx) => ({
    ID: `res-${rIdx + 1}`,
    Name: r.name,
    Hide: r.hide,
    AreaCode: r.areaCode,
    Phone: r.phone,
    DirectoryCode: r.directoryCode,
    EntryCode: r.entryCode,
    SecurityLevel: r.securityLevel,
    DeviceType: r.cards[0] ? 'C' : '',
    Device: r.cards[0]?.device ?? '',
    MultiDevice: r.cards.length > 1 ? '+' : ' ',
    Floor: r.floor,
    ElevatorRefno: String(r.elevatorRefno),
    Notes: r.notes,
    ExtraDevices: r.cards
      .slice(1)
      .map(
        (c) =>
          `C\t\t${c.device}\t\t${lookupSeededCardNote(beforeCardNotes, 'resident', r.directoryCode, c.device, c.notes)}\r\n`,
      )
      .join(''),
  }));
  state.residentDevices = before.residents.flatMap((r, rIdx) =>
    r.cards.map((c, cIdx) => ({
      ResidentID: `res-${rIdx + 1}`,
      DeviceID: `rd-${rIdx + 1}-${cIdx + 1}`,
      DeviceType: 'C',
      Device: c.device,
      Notes: lookupSeededCardNote(beforeCardNotes, 'resident', r.directoryCode, c.device, c.notes),
    })),
  );
  state.vendorRows = before.vendors.map((v, vIdx) => ({
    ID: `ven-${vIdx + 1}`,
    Name: v.name,
    DirectoryCode: v.directoryCode,
    EntryCode: v.entryCode,
    SecurityLevel: v.securityLevel,
    DeviceType: v.cards[0] ? 'C' : '',
    Device: v.cards[0]?.device ?? '',
    MultiDevice: v.cards.length > 1 ? '+' : ' ',
    Floor: v.floor,
    ElevatorRefno: String(v.elevatorRefno),
    Notes: v.notes,
    ExtraDevices: v.cards
      .slice(1)
      .map(
        (c) =>
          `C\t\t${c.device}\t\t${lookupSeededCardNote(beforeCardNotes, 'vendor', v.directoryCode, c.device, c.notes)}\r\n`,
      )
      .join(''),
  }));
  state.vendorDevices = before.vendors.flatMap((v, vIdx) =>
    v.cards.map((c, cIdx) => ({
      VendorID: `ven-${vIdx + 1}`,
      DeviceID: `vd-${vIdx + 1}-${cIdx + 1}`,
      DeviceType: 'C',
      Device: c.device,
      Notes: lookupSeededCardNote(beforeCardNotes, 'vendor', v.directoryCode, c.device, c.notes),
    })),
  );
}

describe('step traces (AA-14)', () => {
  let browser: Browser;

  before(async () => {
    browser = await launchTestBrowser();
  });

  after(async () => {
    await browser.close();
  });

  test('compact trace format round-trips every case, removals, and escaped JSON Pointer keys', () => {
    const file = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as TraceFile;
    assert.ok(file.cases.length > 0, 'step-traces.json must contain at least one case');
    for (const traceCase of file.cases) {
      const expanded = expandTrace(file, traceCase);
      const recompacted = compactTrace(file.base, expanded);
      assert.deepEqual(recompacted, traceCase, `round-trip mismatch on case ${traceCase.name}`);
      const reexpanded = expandTrace(file, recompacted);
      assert.deepEqual(reexpanded, expanded, `re-expand mismatch on case ${traceCase.name}`);
    }

    const from = {
      'a/b~c': { keep: 1, drop: 'gone' },
      arr: [1, 2],
    };
    const to = {
      'a/b~c': { keep: 2, added: true },
      arr: [1, 3],
    };
    const diff = diffObjects(from, to);
    assert.deepEqual(diff['/a~1b~0c/drop'], REMOVED);
    assert.deepEqual(applyDiff(from, diff), to);
  });

  test('executes compact step-traces.json against the mock portal with both Tracker-off variants', async () => {
    const file = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as TraceFile;
    const expandedCases = file.cases.map((traceCase) => ({
      traceCase,
      expanded: expandTrace(file, traceCase),
    }));

    const updatedCases: Array<TraceCase | undefined> = Array.from({
      length: expandedCases.length,
    });
    const workerCount = Math.min(6, expandedCases.length);
    let nextIndex = 0;
    let failed = false;

    const runWorker = async (): Promise<void> => {
      const portal = await startMockPortal();
      try {
        const session = await openMockSession(browser, portal.baseUrl, 10_000);
        try {
          const page = session.getPage();
          while (!failed) {
            const idx = nextIndex;
            nextIndex += 1;
            const entry = expandedCases[idx];
            if (entry === undefined) {
              return;
            }
            const { traceCase, expanded } = entry;
            portal.reset();
            applyPlanBeforeToMock(portal.state, expanded.before, {
              trackerOffClearsChildren: expanded.trackerOffClearsChildren ?? false,
              hiddenTracker1Enabled: expanded.hiddenTracker1Enabled,
              hiddenTracker2Enabled: expanded.hiddenTracker2Enabled,
              relayControlsFollowTracker: expanded.relayControlsFollowTracker,
              beforeCardNotes: expanded.beforeCardNotes,
            });
            await page.goto(`${portal.baseUrl}/EntrySystemManager.aspx`, {
              waitUntil: 'domcontentloaded',
            });

            const beforeRead = await readFullProjection(session, BINDING);
            const before = normalizeProjection(beforeRead.projection);
            assert.deepEqual(
              before,
              stripHiddenRelaysForComparison(
                expanded.before,
                Boolean(expanded.relayControlsFollowTracker),
              ),
              `mock before state drifted for case ${traceCase.name}`,
            );
            await executeApplyPlan(
              session,
              BINDING.entrySystemId,
              expanded.owners,
              expanded.steps,
              { expectedDirectory: beforeRead.directoryIndex },
            );
            const afterRead = await readFullProjection(session, BINDING);
            const after = normalizeProjection(afterRead.projection);
            const noteOwners = [
              ...after.residents
                .filter((r) => r.cards.length > 0)
                .map((r) => ({ tab: 'resident' as const, directoryCode: r.directoryCode })),
              ...after.vendors
                .filter((v) => v.cards.length > 0)
                .map((v) => ({ tab: 'vendor' as const, directoryCode: v.directoryCode })),
            ];
            const afterCardNotes =
              noteOwners.length > 0
                ? await readCardNotes(
                    session,
                    BINDING.entrySystemId,
                    noteOwners,
                    afterRead.directoryIndex,
                  )
                : [];

            updatedCases[idx] = {
              ...traceCase,
              after: diffObjects(expanded.before, after),
              afterCardNotes,
            };
          }
        } catch (err) {
          failed = true;
          throw err;
        } finally {
          await session.close();
        }
      } finally {
        await portal.close();
      }
    };

    const results = await Promise.allSettled(
      Array.from({ length: workerCount }, () => runWorker()),
    );
    const firstRejection = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (firstRejection !== undefined) {
      throw firstRejection.reason;
    }
    const orderedCases = updatedCases.filter((c): c is TraceCase => c !== undefined);
    assert.equal(orderedCases.length, file.cases.length);

    const coveredKinds = new Set(orderedCases.flatMap((c) => c.steps.map((s) => s.kind)));
    for (const kind of ALL_STEP_KINDS) {
      assert.ok(coveredKinds.has(kind), `missing trace coverage for step kind: ${kind}`);
    }

    if (process.env.UPDATE_STEP_TRACES === '1') {
      const updatedFile: TraceFile = { base: file.base, cases: orderedCases };
      fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(updatedFile, null, 2)}\n`, 'utf8');
      return;
    }
    assert.deepEqual(orderedCases, file.cases, 'step-traces.json differs from a fresh run');
  });
});
