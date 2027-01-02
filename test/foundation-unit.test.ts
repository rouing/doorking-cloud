/**
 * @module test/foundation-unit
 * Non-browser regression tests for Wave 1 Round 1 Step 1 fixes:
 * W-1, W-3, W-4, W-6, W-10, W-12, W-13, W-15, W-16, W-22, W-23, W-24, W-26, W-28, W-30.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';
import {
  errors,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from 'playwright-core';
import { canonicalJson } from '../src/sdk/canonical-json.ts';
import {
  NO_FIELD_FINAL_CHECK,
  cellBoolean,
  dispatchWrite,
  navigateScheduledTransfers,
  navigateTree,
  readControls,
  readOnclickConfirmText,
  readWebDataGrid,
  selectGridRowByKey,
  setGridCheckboxCell,
  waitForAsyncPostBack,
  withCleanup,
  withPopupPage,
} from '../src/sdk/dom-helpers.ts';
import { verifyGateBinding } from '../src/sdk/entry-systems.ts';
import {
  DkCloudAuthError,
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import {
  PRODUCTION_PORTAL_CONTRACT,
  assertDeviceDeleteContract,
  assertHolidayToggleContract,
  assertSendSessionEventContract,
} from '../src/sdk/portal-contract.ts';
import { buildHostResolverRulesArg, DoorKingSession } from '../src/sdk/session.ts';
import type { EntrySystem } from '../src/sdk/types.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';

function makeEntrySystem(overrides: Partial<EntrySystem> = {}): EntrySystem {
  return {
    id: '10001',
    entrySystemName: 'Synthetic Gate',
    contactName: 'Ops',
    contactPhone: '5550100',
    systemPhone: '(555) 0100',
    masterCode: '1234',
    permission: 'Full Access',
    status: 'Active',
    ownerName: 'Owner',
    ...overrides,
  };
}

class FakeDialog {
  readonly typeName: string;
  readonly text: string;
  accepted = false;
  dismissed = false;

  constructor(typeName: string, text: string) {
    this.typeName = typeName;
    this.text = text;
  }

  type(): string {
    return this.typeName;
  }

  message(): string {
    return this.text;
  }

  async accept(): Promise<void> {
    this.accepted = true;
  }

  async dismiss(): Promise<void> {
    this.dismissed = true;
  }
}

interface FakePageOptions {
  url?: string;
  evaluateImpl?: (fn: unknown, arg?: unknown) => Promise<unknown>;
  gotoImpl?: (url: string) => Promise<void>;
  fillImpl?: (selector: string, value: string) => Promise<void>;
  clickImpl?: (selector: string) => Promise<void>;
  locatorImpl?: (selector: string) => unknown;
  waitForSelectorImpl?: (selector: string) => Promise<void>;
  waitForFunctionImpl?: () => Promise<void>;
  waitForLoadStateImpl?: () => Promise<void>;
  closeImpl?: () => Promise<void>;
}

function makeFakePage(opts: FakePageOptions = {}): {
  page: Page;
  emitter: EventEmitter;
  state: { url: string; closed: boolean };
} {
  const emitter = new EventEmitter();
  const state = {
    url: opts.url ?? 'https://access.doorking.com/EntrySystemManager.aspx',
    closed: false,
  };

  const page = {
    url: () => state.url,
    isClosed: () => state.closed,
    setDefaultTimeout: () => undefined,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
    },
    goto: async (url: string) => {
      if (opts.gotoImpl) {
        await opts.gotoImpl(url);
        return;
      }
      state.url = url;
    },
    fill: async (selector: string, value: string) => {
      await opts.fillImpl?.(selector, value);
    },
    click: async (selector: string) => {
      await opts.clickImpl?.(selector);
    },
    locator: (selector: string) => {
      if (opts.locatorImpl) {
        return opts.locatorImpl(selector);
      }
      return {
        count: async () => 0,
        textContent: async () => '',
        getAttribute: async () => null,
        scrollIntoViewIfNeeded: async () => undefined,
        click: async () => undefined,
      };
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (opts.evaluateImpl) {
        return opts.evaluateImpl(fn, arg);
      }
      return undefined;
    },
    waitForSelector: async (selector: string) => {
      await opts.waitForSelectorImpl?.(selector);
    },
    waitForFunction: async () => {
      await opts.waitForFunctionImpl?.();
    },
    waitForLoadState: async () => {
      await opts.waitForLoadStateImpl?.();
    },
    close: async () => {
      if (opts.closeImpl) {
        await opts.closeImpl();
      }
      state.closed = true;
    },
  };

  return { page: page as unknown as Page, emitter, state };
}

function makeFakeContext(page: Page, onRoute?: (url: string) => void): BrowserContext {
  const ctx = {
    newPage: async () => page,
    route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => {
      if (onRoute) {
        await handler({
          request: () => ({ url: 'https://example.invalid/x.js' }),
          continue: async () => onRoute('continue'),
          abort: async (reason: string) => onRoute(reason),
        });
      }
    },
    close: async () => undefined,
  };
  return ctx as unknown as BrowserContext;
}

describe('W-3 & X-5: verifyGateBinding enforces PortalContract allowlists', () => {
  test('PRODUCTION_PORTAL_CONTRACT allows live-proven entry system binding and leaves only device deletes unverified', () => {
    const binding = { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' };
    assert.equal(
      verifyGateBinding(
        [makeEntrySystem({ permission: 'use', status: '' })],
        binding,
        PRODUCTION_PORTAL_CONTRACT,
      ).id,
      '10001',
    );

    assert.throws(
      () =>
        verifyGateBinding([makeEntrySystem()], binding, {
          ...SYNTHETIC_PORTAL_CONTRACT,
          acceptedPermissions: [],
          acceptedStatuses: [],
        }),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.code === 'CLOUD_INCOMPLETE_READ' &&
        err.details?.reason === 'portal_contract_unverified' &&
        Array.isArray(err.details.missing) &&
        err.details.missing.includes('acceptedPermissions') &&
        err.details.missing.includes('acceptedStatuses'),
    );

    // Unset sendGridRowKey, deviceDeletes, and holidayToggleConfirm must not block verifyGateBinding.
    assert.equal(
      verifyGateBinding([makeEntrySystem()], binding, {
        ...SYNTHETIC_PORTAL_CONTRACT,
        sendGridRowKey: null,
        deviceDeletes: {
          resident: { confirm: null, panel: null },
          vendor: { confirm: null, panel: null },
        },
        holidayToggleConfirm: null,
      }).id,
      '10001',
    );

    assert.deepEqual(PRODUCTION_PORTAL_CONTRACT.deviceDeletes.resident, {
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
    });
    assert.deepEqual(PRODUCTION_PORTAL_CONTRACT.deviceDeletes.vendor, {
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
    });
    assert.deepEqual(assertDeviceDeleteContract(PRODUCTION_PORTAL_CONTRACT, 'resident'), {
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
    });
    assert.deepEqual(
      assertDeviceDeleteContract(PRODUCTION_PORTAL_CONTRACT, 'vendor'),
      PRODUCTION_PORTAL_CONTRACT.deviceDeletes.vendor,
    );
    const holidayContract = assertHolidayToggleContract(PRODUCTION_PORTAL_CONTRACT);
    assert.equal(holidayContract.kind, 'function');
    if (holidayContract.kind === 'function') {
      assert.equal(holidayContract.functionName, 'securityLevelWarning');
      assert.equal(
        holidayContract.enableConfirmPattern.test(
          'Enabling Holidays for Security Levels will make\nTZ4 the Holiday schedule on All Security Levels.\nAre you sure?',
        ),
        true,
      );
      assert.equal(
        holidayContract.enableConfirmPattern.test(
          'Enabling Holidays for Security Levels will make\nTZ10 the Holiday schedule on All Security Levels.\nAre you sure?',
        ),
        false,
      );
    }
    assert.equal(
      assertSendSessionEventContract(PRODUCTION_PORTAL_CONTRACT, 'full'),
      'Send All Data',
    );
    assert.throws(
      () => assertSendSessionEventContract(PRODUCTION_PORTAL_CONTRACT, 'delta'),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'portal_contract_unverified',
    );

    // Untrimmed status/permission values must not match exact allowlists.
    assert.throws(
      () =>
        verifyGateBinding(
          [makeEntrySystem({ permission: ' use ', status: '' })],
          binding,
          PRODUCTION_PORTAL_CONTRACT,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'BINDING_MISMATCH' &&
        err.details?.reason === 'unaccepted_permission',
    );
    assert.throws(
      () =>
        verifyGateBinding(
          [makeEntrySystem({ permission: 'use', status: '   ' })],
          binding,
          PRODUCTION_PORTAL_CONTRACT,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'BINDING_MISMATCH' &&
        err.details?.reason === 'missing_status',
    );
  });

  test('rejects empty and whitespace status', () => {
    for (const status of ['', '   ']) {
      assert.throws(
        () =>
          verifyGateBinding(
            [makeEntrySystem({ status })],
            { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' },
            SYNTHETIC_PORTAL_CONTRACT,
          ),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'BINDING_MISMATCH' &&
          err.details?.reason === 'missing_status',
      );
    }
  });

  test('rejects empty and whitespace permission', () => {
    for (const permission of ['', '  \t ']) {
      assert.throws(
        () =>
          verifyGateBinding(
            [makeEntrySystem({ permission })],
            { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' },
            SYNTHETIC_PORTAL_CONTRACT,
          ),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'BINDING_MISMATCH' &&
          err.details?.reason === 'missing_permission',
      );
    }
  });

  test('unknown permission or status is refused', () => {
    const binding = { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' };
    for (const status of ['Inactive', 'Pending', 'Enabled']) {
      assert.throws(
        () => verifyGateBinding([makeEntrySystem({ status })], binding, SYNTHETIC_PORTAL_CONTRACT),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'BINDING_MISMATCH' &&
          err.details?.reason === 'unaccepted_status',
      );
    }
    for (const permission of ['Read Only', 'ReadWrite', 'Admin']) {
      assert.throws(
        () =>
          verifyGateBinding([makeEntrySystem({ permission })], binding, SYNTHETIC_PORTAL_CONTRACT),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'BINDING_MISMATCH' &&
          err.details?.reason === 'unaccepted_permission',
      );
    }
    assert.equal(
      verifyGateBinding([makeEntrySystem()], binding, SYNTHETIC_PORTAL_CONTRACT).id,
      '10001',
    );
  });
});

describe('canonicalJson', () => {
  test('sorts object keys deterministically and normalizes undefined', () => {
    assert.equal(
      canonicalJson({ b: 2, a: { d: 4, c: undefined, b: [1, undefined, { y: 2, x: 1 }] } }),
      '{"a":{"b":[1,null,{"x":1,"y":2}],"d":4},"b":2}',
    );
  });
});

describe('cellBoolean', () => {
  test('accepts only real booleans', () => {
    assert.equal(cellBoolean(true, 'grd', 'Enabled'), true);
    assert.equal(cellBoolean(false, 'grd', 'Enabled'), false);
    for (const bad of ['true', 'false', 1, 0, null, undefined]) {
      assert.throws(() => cellBoolean(bad, 'grd', 'Enabled'), DkCloudIncompleteReadError);
    }
  });
});

describe('W-6: host resolver rules and origin assertions', () => {
  test('buildHostResolverRulesArg derives rule from baseUrl including loopback', () => {
    assert.equal(
      buildHostResolverRulesArg('https://access.doorking.com'),
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE access.doorking.com, EXCLUDE ajax.googleapis.com',
    );
    assert.equal(
      buildHostResolverRulesArg('http://127.0.0.1:43210'),
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ajax.googleapis.com',
    );
    assert.equal(
      buildHostResolverRulesArg('http://[::1]:43210'),
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ::1, EXCLUDE ajax.googleapis.com',
    );
    assert.equal(
      buildHostResolverRulesArg('https://ajax.googleapis.com'),
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ajax.googleapis.com',
    );
  });

  test('launchBrowser rejects caller-supplied --host-resolver-rules overrides', async () => {
    await assert.rejects(
      () =>
        DoorKingSession.launchBrowser({
          launchArgs: ['--host-resolver-rules=MAP * 127.0.0.1'],
        }),
      DkCloudValidationError,
    );
  });

  test('loginOnContext refuses to fill credentials when goto redirects off origin', async () => {
    let filled = false;
    const { page, state } = makeFakePage({
      gotoImpl: async () => {
        state.url = 'https://evil.example/login';
      },
      fillImpl: async () => {
        filled = true;
      },
    });
    const ctx = makeFakeContext(page);
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(ctx, {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      DkCloudTransportError,
    );
    assert.equal(filled, false);
    assert.equal(state.closed, true);
  });

  test('loginOnContext rejects off-origin redirect after clicking login button', async () => {
    const { page, state } = makeFakePage({
      gotoImpl: async () => {
        state.url = 'https://access.doorking.com/';
      },
      clickImpl: async () => {
        state.url = 'https://other.example/EntrySystemManager.aspx';
      },
    });
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(makeFakeContext(page), {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      DkCloudTransportError,
    );
  });
});

describe('W-22: login error classification', () => {
  test('returns AUTH_FAILED only when #body_lblMsg has text', async () => {
    const { page, state } = makeFakePage({
      gotoImpl: async () => {
        state.url = 'https://access.doorking.com/';
      },
      locatorImpl: () => ({
        page: () => page,
        count: async () => 1,
        textContent: async () => 'Invalid user ID or password.',
      }),
    });
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(makeFakeContext(page), {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      (err: unknown) => err instanceof DkCloudAuthError && err.code === 'AUTH_FAILED',
    );
  });

  test('returns CLOUD_TRANSPORT_ERROR when login stays on non-manager page without #body_lblMsg text', async () => {
    const { page, state } = makeFakePage({
      gotoImpl: async () => {
        state.url = 'https://access.doorking.com/Maintenance.aspx';
      },
      locatorImpl: () => ({
        page: () => page,
        count: async () => 0,
        textContent: async () => '',
      }),
    });
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(makeFakeContext(page), {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.code === 'CLOUD_TRANSPORT_ERROR',
    );
  });

  test('maps Playwright TimeoutError to TIMEOUT and non-TimeoutError with "Timeout" text to CLOUD_TRANSPORT_ERROR', async () => {
    const timeoutPage = makeFakePage({
      gotoImpl: async () => {
        throw new errors.TimeoutError('page.goto: Timeout 1000ms exceeded');
      },
    });
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(makeFakeContext(timeoutPage.page), {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      (err: unknown) => err instanceof DkCloudTimeoutError && err.code === 'TIMEOUT',
    );

    const dnsPage = makeFakePage({
      gotoImpl: async () => {
        throw new Error('net::ERR_NAME_NOT_RESOLVED (fake Timeout hint)');
      },
    });
    await assert.rejects(
      () =>
        DoorKingSession.loginOnContext(makeFakeContext(dnsPage.page), {
          browser: {} as Parameters<typeof DoorKingSession.loginOnContext>[1]['browser'],
          username: 'u',
          password: 'p',
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 1000,
        }),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.code === 'CLOUD_TRANSPORT_ERROR',
    );
  });
});

describe('W-15, W-16, W-24: waitForAsyncPostBack outcomes, validation, and probe errors', () => {
  test('returns "postback" on normal endRequest and "navigated" on both missingSlot and destroyed context', async () => {
    let evalCall = 0;
    const normalPage = makeFakePage({
      evaluateImpl: async () => {
        evalCall += 1;
        return evalCall === 1 ? { ok: true, isLogin: false } : { error: null };
      },
    });
    assert.equal(await waitForAsyncPostBack(normalPage.page, async () => {}), 'postback');

    // missingSlot path with allowRedirect: true
    let missingSlotCall = 0;
    const missingSlotPage = makeFakePage({
      url: 'https://access.doorking.com/SendData.aspx',
      evaluateImpl: async () => {
        missingSlotCall += 1;
        if (missingSlotCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (missingSlotCall === 2) {
          return { error: 'missing', missingSlot: true };
        }
        return false; // detectLoginRedirect -> not login
      },
    });
    assert.equal(
      await waitForAsyncPostBack(
        missingSlotPage.page,
        async () => {
          missingSlotPage.emitter.emit('domcontentloaded');
        },
        { allowRedirect: true },
      ),
      'navigated',
    );

    // missingSlot path with allowRedirect: false
    let missingNoAllowCall = 0;
    const missingNoAllowPage = makeFakePage({
      url: 'https://access.doorking.com/EntrySystemManager.aspx',
      evaluateImpl: async () => {
        missingNoAllowCall += 1;
        if (missingNoAllowCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (missingNoAllowCall === 2) {
          return { error: 'missing', missingSlot: true };
        }
        return false;
      },
    });
    await assert.rejects(
      () =>
        waitForAsyncPostBack(
          missingNoAllowPage.page,
          async () => {
            missingNoAllowPage.emitter.emit('domcontentloaded');
          },
          { allowRedirect: false },
        ),
      DkCloudTransportError,
    );

    // destroyed context path with allowRedirect: true
    let destroyedCall = 0;
    const destroyedPage = makeFakePage({
      url: 'https://access.doorking.com/SendData.aspx',
      evaluateImpl: async () => {
        destroyedCall += 1;
        if (destroyedCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (destroyedCall === 2) {
          throw new Error('Execution context was destroyed');
        }
        return false;
      },
    });
    assert.equal(
      await waitForAsyncPostBack(
        destroyedPage.page,
        async () => {
          destroyedPage.emitter.emit('domcontentloaded');
        },
        { allowRedirect: true },
      ),
      'navigated',
    );
  });

  test('W-24: detectLoginRedirect propagates probe error instead of returning false', async () => {
    let call = 0;
    const probeError = new Error('Target page probe crashed');
    const { page, emitter } = makeFakePage({
      url: 'https://access.doorking.com/SendData.aspx',
      evaluateImpl: async () => {
        call += 1;
        if (call === 1) {
          return { ok: true, isLogin: false };
        }
        if (call === 2) {
          return { error: 'missing', missingSlot: true };
        }
        throw probeError;
      },
    });
    await assert.rejects(
      () =>
        waitForAsyncPostBack(
          page,
          async () => {
            emitter.emit('domcontentloaded');
          },
          { allowRedirect: true },
        ),
      (err: unknown) => err === probeError,
    );
  });

  test('W-16: throws DkCloudValidationError when validationErrors returned', async () => {
    let call = 0;
    const { page } = makeFakePage({
      evaluateImpl: async () => {
        call += 1;
        return call === 1
          ? { ok: true, isLogin: false }
          : { error: null, validationErrors: ['Code required.'] };
      },
    });
    await assert.rejects(
      () => waitForAsyncPostBack(page, async () => {}),
      (err: unknown) => err instanceof DkCloudValidationError && /Code required/.test(err.message),
    );
  });
});

describe('W-1, W-13, W-16, W-28: dispatchWrite and readOnclickConfirmText', () => {
  test('follows exact trial -> recheck -> onDispatch -> click -> settle -> assertPostBackAccepted order', async () => {
    const events: string[] = [];
    const { page } = makeFakePage({
      evaluateImpl: async () => {
        const count = events.filter((e) => e.startsWith('eval')).length;
        events.push(`eval-${count}`);
        if (count === 0) {
          return { ok: true, isLogin: false };
        }
        if (count === 1) {
          events.push('real-click');
          return null; // executePreDispatchInPage atomic click
        }
        if (count === 2) {
          return { error: null };
        }
        if (count === 3) {
          return false; // assertPostBackAccepted -> detectLoginRedirect
        }
        return { validationErrors: [], messages: [] };
      },
    });
    const locator = {
      page: () => page,
      elementHandle: async () => ({ dispose: async () => {} }),
      click: async (opts?: { trial?: boolean }) => {
        events.push(opts?.trial ? 'trial-click' : 'real-click');
      },
    } as unknown as Locator;

    const outcome = await dispatchWrite(
      page,
      { kind: 'click', locator },
      {
        action: 'save resident',
        startTimeoutMs: 5_000,
        expectedSuccessMessage: { selector: '#lblMsg', text: '' },
        finalCheck: NO_FIELD_FINAL_CHECK,
        answerTimeoutMs: 5_000,
        deadlineAt: Date.now() + 5000,
        onDispatch: () => {
          events.push('onDispatch');
        },
      },
    );
    assert.equal(outcome, 'postback');
    assert.deepEqual(events, [
      'trial-click',
      'eval-0',
      'onDispatch',
      'eval-1',
      'real-click',
      'eval-2',
      'eval-3',
      'eval-4',
    ]);
  });

  test('trial timeout or post-trial deadline expiry skips onDispatch and real click', async () => {
    let dispatched = 0;
    let realClicked = 0;
    const { page } = makeFakePage();

    const timeoutLocator = {
      page: () => page,
      elementHandle: async () => ({ dispose: async () => {} }),
      click: async (opts?: { trial?: boolean }) => {
        if (opts?.trial) {
          throw new errors.TimeoutError('Element is disabled');
        }
        realClicked += 1;
      },
    } as unknown as Locator;

    await assert.rejects(
      () =>
        dispatchWrite(
          page,
          { kind: 'click', locator: timeoutLocator },
          {
            action: 'disabled save',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            deadlineAt: Date.now() + 100,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudTimeoutError,
    );
    assert.equal(dispatched, 0);
    assert.equal(realClicked, 0);

    // Expire deadline inside trial click (fresh healthy page).
    const { page: page2 } = makeFakePage();
    let deadline = Date.now() + 1000;
    const slowTrialLocator = {
      page: () => page2,
      elementHandle: async () => ({ dispose: async () => {} }),
      click: async (opts?: { trial?: boolean }) => {
        if (opts?.trial) {
          deadline = Date.now() - 1;
          return;
        }
        realClicked += 1;
      },
    } as unknown as Locator;
    await assert.rejects(
      () =>
        dispatchWrite(
          page2,
          { kind: 'click', locator: slowTrialLocator },
          {
            action: 'late trial save',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            get deadlineAt() {
              return deadline;
            },
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudTimeoutError,
    );
    assert.equal(dispatched, 0);
    assert.equal(realClicked, 0);
  });

  test('dispatchWrite never withdraws evidence on dismissed dialogs, validation errors, or timeouts', async () => {
    const dialogPage = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('add_endRequest')) {
          return { ok: true, isLogin: false };
        }
        return { error: null };
      },
    });
    // Intercept atomic click calls inside evaluateImpl for dialog test double.
    let activeDialogClick: (() => void) | null = null;
    const origEval = dialogPage.page.evaluate.bind(dialogPage.page);
    (
      dialogPage.page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> }
    ).evaluate = async (fn: unknown, arg?: unknown) => {
      if (
        arg &&
        typeof arg === 'object' &&
        'action' in arg &&
        arg.action &&
        typeof arg.action === 'object' &&
        'kind' in arg.action &&
        arg.action.kind === 'click'
      ) {
        activeDialogClick?.();
        return null;
      }
      return origEval(fn as () => unknown, arg);
    };

    // 1. Unexpected confirm is dismissed fast with DkCloudValidationError; onDispatch still fired once.
    let dispatched = 0;
    const dialog = new FakeDialog('confirm', 'Unexpected message');
    activeDialogClick = () => {
      dialogPage.emitter.emit('dialog', dialog);
    };
    await assert.rejects(
      () =>
        dispatchWrite(
          dialogPage.page,
          {
            kind: 'click',
            locator: {
              page: () => dialogPage.page,
              elementHandle: async () => ({ dispose: async () => {} }),
              click: async (opts?: { trial?: boolean }) => {
                if (!opts?.trial) {
                  activeDialogClick?.();
                }
              },
            } as unknown as Locator,
          },
          {
            action: 'delete resident',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            confirmText: 'Delete resident?',
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(dialog.dismissed, true);
    assert.equal(dispatched, 1);

    // 2. Alert is dismissed fast with DkCloudValidationError; onDispatch still fired once.
    dispatched = 0;
    const alertDialog = new FakeDialog('alert', 'Unexpected alert');
    activeDialogClick = () => {
      dialogPage.emitter.emit('dialog', alertDialog);
    };
    await assert.rejects(
      () =>
        dispatchWrite(
          dialogPage.page,
          {
            kind: 'click',
            locator: {
              page: () => dialogPage.page,
              elementHandle: async () => ({ dispose: async () => {} }),
              click: async () => {},
            } as unknown as Locator,
          },
          {
            action: 'unexpected alert',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(alertDialog.dismissed, true);
    assert.equal(dispatched, 1);

    // 3. Second matching confirm is dismissed after first is accepted.
    dispatched = 0;
    const firstConfirm = new FakeDialog('confirm', 'Delete resident?');
    const secondConfirm = new FakeDialog('confirm', 'Delete resident?');
    activeDialogClick = () => {
      dialogPage.emitter.emit('dialog', firstConfirm);
      dialogPage.emitter.emit('dialog', secondConfirm);
    };
    await assert.rejects(
      () =>
        dispatchWrite(
          dialogPage.page,
          {
            kind: 'click',
            locator: {
              page: () => dialogPage.page,
              elementHandle: async () => ({ dispose: async () => {} }),
              click: async () => {},
            } as unknown as Locator,
          },
          {
            action: 'duplicate confirm',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            confirmText: 'Delete resident?',
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(firstConfirm.accepted, true);
    assert.equal(secondConfirm.dismissed, true);
    assert.equal(dispatched, 1);

    // 4. Client-side Page_IsValid=false fails fast with DkCloudValidationError; evidence stays.
    let validCall = 0;
    const invalidPage = makeFakePage({
      evaluateImpl: async () => {
        validCall += 1;
        if (validCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (validCall === 2) {
          return null;
        }
        return { error: null, validationErrors: ['Required field'] };
      },
    });
    dispatched = 0;
    await assert.rejects(
      () =>
        dispatchWrite(
          invalidPage.page,
          { kind: 'commit', gridId: 'grdTest' },
          {
            action: 'grid commit',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(dispatched, 1);

    // 5. Server error after settled postback fails with DkCloudValidationError; evidence stays.
    let serverErrCall = 0;
    const serverErrPage = makeFakePage({
      evaluateImpl: async () => {
        serverErrCall += 1;
        if (serverErrCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (serverErrCall === 2) {
          return null;
        }
        if (serverErrCall === 3) {
          return { error: null };
        }
        if (serverErrCall === 4) {
          return false;
        }
        return {
          validationErrors: [],
          messages: [{ selector: '#lblMsg', text: 'Error: duplicate code', isErrorStyle: true }],
        };
      },
    });
    dispatched = 0;
    await assert.rejects(
      () =>
        dispatchWrite(
          serverErrPage.page,
          { kind: 'commit', gridId: 'grdTest' },
          {
            action: 'server rejected commit',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudTransportError,
    );
    assert.equal(dispatched, 1);

    // 6. Missing expected confirm dialog fails closed with DkCloudTransportError; evidence stays.
    let noDialogCall = 0;
    const noDialogPage = makeFakePage({
      evaluateImpl: async () => {
        noDialogCall += 1;
        if (noDialogCall === 1) {
          return { ok: true, isLogin: false };
        }
        if (noDialogCall === 2) {
          return null;
        }
        return { error: null };
      },
    });
    dispatched = 0;
    await assert.rejects(
      () =>
        dispatchWrite(
          noDialogPage.page,
          { kind: 'commit', gridId: 'grdTest' },
          {
            action: 'missing confirm delete',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            confirmText: 'Delete resident?',
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudTransportError,
    );
    assert.equal(dispatched, 1);

    // 7. Click timeout keeps evidence.
    dispatched = 0;
    activeDialogClick = () => {
      throw new errors.TimeoutError('Timeout after pointer dispatch');
    };
    await assert.rejects(
      () =>
        dispatchWrite(
          dialogPage.page,
          {
            kind: 'click',
            locator: {
              page: () => dialogPage.page,
              elementHandle: async () => ({ dispose: async () => {} }),
              click: async () => {},
            } as unknown as Locator,
          },
          {
            action: 'click timeout',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      DkCloudTimeoutError,
    );
    assert.equal(dispatched, 1);
  });

  test('readOnclickConfirmText parses single/double quotes and returns null when absent', async () => {
    const { page: dummyPage } = makeFakePage();
    const makeLoc = (attr: string | null) =>
      ({ page: () => dummyPage, getAttribute: async () => attr }) as unknown as Locator;

    assert.equal(
      await readOnclickConfirmText(
        makeLoc(`if (!confirm('Delete resident?')) return false; __doPostBack('a','b');`),
      ),
      'Delete resident?',
    );
    assert.equal(
      await readOnclickConfirmText(makeLoc(`return confirm("Delete \\"vendor\\" device?");`)),
      'Delete "vendor" device?',
    );
    assert.equal(await readOnclickConfirmText(makeLoc('__doPostBack()')), null);
    assert.equal(await readOnclickConfirmText(makeLoc(null)), null);
  });
});

describe('W-4: explicit keyColumn uniqueness across pages', () => {
  test('selectGridRowByKey rejects missing_key_column, missing_row, and duplicate_row across pages', async () => {
    const missingKeyColPage = makeFakePage({
      evaluateImpl: async () => ({
        status: 'missing_key_column',
        matches: [],
        pageIndex: 0,
        pageCount: 1,
      }),
    });
    await assert.rejects(
      () =>
        selectGridRowByKey(
          missingKeyColPage.page,
          'grd',
          { kind: 'column', name: 'BadCol' },
          '10001',
        ),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'missing_key_column',
    );

    const missingRowPage = makeFakePage({
      evaluateImpl: async () => ({ status: 'ok', matches: [], pageIndex: 0, pageCount: 1 }),
    });
    await assert.rejects(
      () => selectGridRowByKey(missingRowPage.page, 'grd', { kind: 'column', name: 'ID' }, '10001'),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'missing_row',
    );

    // Duplicate across two pages (page 0 has 1 match, page 1 has 1 match).
    let inspectCalls = 0;
    const dupPage = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('__dkPostBackQueue')) {
          return src.includes('add_endRequest') ? { ok: true, isLogin: false } : { error: null };
        }
        if (src.includes('set_pageIndex')) {
          return undefined;
        }
        inspectCalls += 1;
        return {
          status: 'ok',
          matches: [{ pageIndex: inspectCalls - 1, rowIndex: 0, rowkeyAttr: 'k', tdIndex: 0 }],
          pageIndex: inspectCalls - 1,
          pageCount: 2,
        };
      },
    });
    await assert.rejects(
      () => selectGridRowByKey(dupPage.page, 'grd', { kind: 'column', name: 'ID' }, '70002'),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'duplicate_row' &&
        err.details?.matchCount === 2,
    );
  });

  test('Y-3: traversal verifies page count stability and return-to-page index', async () => {
    let inspect = 0;
    const changedCountPage = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('__dkPostBackQueue')) {
          return src.includes('add_endRequest') ? { ok: true, isLogin: false } : { error: null };
        }
        if (src.includes('set_pageIndex')) {
          return undefined;
        }
        inspect += 1;
        return {
          status: 'ok',
          matches: [],
          pageIndex: inspect - 1,
          pageCount: inspect === 1 ? 2 : 3,
          rowCount: 0,
        };
      },
    });
    await assert.rejects(
      () =>
        selectGridRowByKey(changedCountPage.page, 'grd', { kind: 'column', name: 'ID' }, '10001'),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'page_count_changed',
    );

    let returnInspect = 0;
    const stalledReturnPage = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('__dkPostBackQueue')) {
          return src.includes('add_endRequest') ? { ok: true, isLogin: false } : { error: null };
        }
        if (src.includes('set_pageIndex')) {
          return undefined;
        }
        returnInspect += 1;
        // Page 0 has the match, page 1 is empty, return move to page 0 stalls on page 1.
        if (returnInspect === 1) {
          return {
            status: 'ok',
            matches: [{ pageIndex: 0, rowIndex: 0, rowkeyAttr: '10001', tdIndex: 0 }],
            pageIndex: 0,
            pageCount: 2,
            rowCount: 1,
          };
        }
        return { status: 'ok', matches: [], pageIndex: 1, pageCount: 2, rowCount: 0 };
      },
    });
    await assert.rejects(
      () =>
        selectGridRowByKey(stalledReturnPage.page, 'grd', { kind: 'column', name: 'ID' }, '10001'),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'page_index_mismatch' &&
        err.details?.requestedPageIndex === 0 &&
        err.details?.actualPageIndex === 1,
    );
  });

  test('setGridCheckboxCell skips onDispatch when row is missing or EditingCore is absent', async () => {
    const { page } = makeFakePage({
      evaluateImpl: async () => ({
        status: 'missing_editing_core',
        matches: [],
        pageIndex: 0,
        pageCount: 1,
      }),
    });
    let dispatched = 0;
    await assert.rejects(
      () =>
        setGridCheckboxCell(
          page,
          'grdSendData',
          { kind: 'column', name: 'EntrySystemID' },
          '10001',
          'SendNow',
          true,
          {
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'missing_editing_core',
    );
    assert.equal(dispatched, 0);
  });

  test('W-13: setGridCheckboxCell refuses in-page deadline_exceeded during read-only check before onDispatch', async () => {
    const { page } = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('targetCol')) {
          return {
            status: 'ok',
            matches: [{ pageIndex: 0, rowIndex: 0, rowkeyAttr: '10001', tdIndex: 0 }],
            pageIndex: 0,
            pageCount: 1,
            rowCount: 1,
          };
        }
        if (src.includes('add_endRequest')) {
          return { ok: true, isLogin: false };
        }
        if (src.includes('__dkPostBackQueue')) {
          return undefined;
        }
        return {
          kind: 'gridCell',
          gridId: 'grdSendData',
          key: { kind: 'column', name: 'EntrySystemID' },
          rowKey: '10001',
          columnKey: 'SendNow',
          reason: 'missing_row',
        };
      },
    });
    let dispatched = 0;
    await assert.rejects(
      () =>
        setGridCheckboxCell(
          page,
          'grdSendData',
          { kind: 'column', name: 'EntrySystemID' },
          '10001',
          'SendNow',
          true,
          {
            deadlineAt: Date.now() + 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'missing_row',
    );
    assert.equal(dispatched, 0);
  });
});

describe('Y-4: postback in progress refusal', () => {
  test('refuses to arm dispatchWrite while an earlier async postback is in progress', async () => {
    const { page } = makeFakePage({
      evaluateImpl: async () => ({ ok: false, inProgress: true, isLogin: false }),
    });
    let dispatched = 0;
    await assert.rejects(
      () =>
        dispatchWrite(
          page,
          { kind: 'commit', gridId: 'grdTest' },
          {
            action: 'blocked write',
            startTimeoutMs: 5_000,
            expectedSuccessMessage: { selector: '#lblMsg', text: '' },
            finalCheck: NO_FIELD_FINAL_CHECK,
            answerTimeoutMs: 5_000,
            onDispatch: () => {
              dispatched += 1;
            },
          },
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.details?.reason === 'postback_in_progress',
    );
    assert.equal(dispatched, 0);
  });
});

describe('Y-7 & Y-9: readWebDataGrid includeDataKey and nonNullColumns', () => {
  test('rejects non-array dataKey when includeDataKey is true and surfaces missing columns vs null cells', async () => {
    const badKeyPage = makeFakePage({
      evaluateImpl: async () => ({ status: 'invalid_data_key', rowIndex: 0 }),
    });
    await assert.rejects(
      () => readWebDataGrid(badKeyPage.page, 'grd', { columns: ['SendNow'], includeDataKey: true }),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.details?.reason === 'invalid_data_key',
    );

    let capturedReqCols: string[] | undefined;
    let capturedStrictCols: string[] | undefined;
    const colsPage = makeFakePage({
      evaluateImpl: async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === 'object' && 'reqCols' in arg && Array.isArray(arg.reqCols)) {
          capturedReqCols = arg.reqCols;
        }
        if (
          arg &&
          typeof arg === 'object' &&
          'strictCols' in arg &&
          Array.isArray(arg.strictCols)
        ) {
          capturedStrictCols = arg.strictCols;
        }
        return {
          status: 'ok',
          rows: [{ cells: { ID: '1', Notes: null }, dataKey: ['1'] }],
          pageIndex: 0,
          pageCount: 1,
        };
      },
    });
    const rows = await readWebDataGrid(colsPage.page, 'grd', {
      columns: ['ID', 'Notes'],
      nonNullColumns: ['ID'],
      includeDataKey: true,
    });
    assert.deepEqual(rows, [{ cells: { ID: '1', Notes: null }, dataKey: ['1'] }]);
    assert.deepEqual(capturedReqCols, ['ID', 'Notes']);
    assert.deepEqual(capturedStrictCols, ['ID']);
  });
});

describe('W-12, W-23: readControls, navigateTree, withPopupPage, and withCleanup', () => {
  test('readControls throws DkCloudIncompleteReadError naming all missing IDs', async () => {
    const { page } = makeFakePage({
      evaluateImpl: async () => ({
        missingIds: ['chkFacilityCode', 'txtFacilityCode_1'],
        values: {},
      }),
    });
    await assert.rejects(
      () =>
        readControls(
          page,
          {
            enabled: { id: 'chkFacilityCode', kind: 'checked' },
            code1: { id: 'txtFacilityCode_1', kind: 'value' },
          },
          { screen: 'FacilityCodes.aspx' },
        ),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        /FacilityCodes\.aspx/.test(err.message) &&
        /chkFacilityCode/.test(err.message) &&
        /txtFacilityCode_1/.test(err.message),
    );
  });

  test('navigateScheduledTransfers refuses blank entrySystemId and changed hdnEntrySystemID with zero clicks', async () => {
    let clicks = 0;
    const { page: emptyPage } = makeFakePage({
      evaluateImpl: async () => {
        clicks += 1;
        return { ok: true, value: null };
      },
    });
    for (const badId of ['', '   ']) {
      await assert.rejects(
        () => navigateScheduledTransfers(emptyPage, badId),
        DkCloudIncompleteReadError,
      );
    }
    assert.equal(clicks, 0);

    let activeSysId = '10001';
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) => {
        if (id === 'hdnEntrySystemID') {
          return { value: activeSysId };
        }
        return {
          click: () => {
            clicks += 1;
          },
        };
      },
    };
    try {
      const { page: driftPage } = makeFakePage({
        evaluateImpl: async (fn: unknown, arg?: unknown) => {
          const src = String(fn);
          if (src.includes('hdnUpdateWarning')) {
            return { ok: true, value: null };
          }
          if (src.includes('add_endRequest')) {
            return { ok: true, isLogin: false };
          }
          if (src.includes('__dkPostBackQueue')) {
            return { error: null };
          }
          if (src.includes('expectedSysId')) {
            activeSysId = '99999';
            return (fn as (input: unknown) => unknown)(arg);
          }
          if (src.includes('includes("\'sSchedTrans\'")')) {
            return { found: true, alreadyLoaded: false, targetId: 'tvw_1' };
          }
          return activeSysId;
        },
      });
      await assert.rejects(
        () => navigateScheduledTransfers(driftPage, '10001'),
        /hdnEntrySystemID changed before clicking sSchedTrans/,
      );
      assert.equal(clicks, 0);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
  test('navigateTree refresh forces click and asserts marker, hdnEntrySystemID, and selected node', async () => {
    let clicked = false;
    let verifyStage = 0;
    const { page } = makeFakePage({
      evaluateImpl: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('hdnUpdateWarning')) {
          return { ok: true, value: null };
        }
        if (src.includes('add_endRequest')) {
          return { ok: true, isLogin: false };
        }
        if (src.includes('el.click()')) {
          clicked = true;
          return undefined;
        }
        if (src.includes('__dkPostBackQueue')) {
          return { error: null };
        }
        verifyStage += 1;
        if (verifyStage === 1) {
          return { found: true, alreadyLoaded: true, targetId: 'tvw_3' };
        }
        return { hasMarker: true, systemMatches: false, selectedMatches: true };
      },
    });
    await assert.rejects(
      () => navigateTree(page, 'SysInfo', '10001', { refresh: true }),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'entry_system_mismatch',
    );
    assert.equal(clicked, true);
  });

  test('Y-6: withPopupPage shares one absolute deadline and maps timeouts to DkCloudTimeoutError', async () => {
    const waitTimeout = makeFakePage({
      gotoImpl: async () => {
        waitTimeout.state.url = 'https://access.doorking.com/Relays.aspx';
      },
      waitForSelectorImpl: async () => {
        throw new errors.TimeoutError('waitForSelector timed out');
      },
    });
    await assert.rejects(
      () =>
        withPopupPage(
          makeFakeContext(waitTimeout.page),
          'https://access.doorking.com/Relays.aspx?user=alice&guid=secret-guid',
          '#btnSave',
          async () => 'never',
          { timeoutMs: 500 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof DkCloudTimeoutError);
        assert.equal(err.code, 'TIMEOUT');
        assert.equal(String(err.details?.url).includes('secret-guid'), false);
        assert.equal(err.details?.url, 'https://access.doorking.com/Relays.aspx');
        return true;
      },
    );
    assert.equal(waitTimeout.state.closed, true);

    const gotoTimeout = makeFakePage({
      gotoImpl: async () => {
        gotoTimeout.state.url = 'https://access.doorking.com/SessionLog.aspx';
        throw new errors.TimeoutError('goto timed out');
      },
    });
    await assert.rejects(
      () =>
        withPopupPage(
          makeFakeContext(gotoTimeout.page),
          'https://access.doorking.com/SessionLog.aspx?guid=secret-guid',
          '#grdSessionLog',
          async () => 'never',
          { deadlineAt: Date.now() + 500 },
        ),
      (err: unknown) =>
        err instanceof DkCloudTimeoutError &&
        err.code === 'TIMEOUT' &&
        err.details?.url === 'https://access.doorking.com/SessionLog.aspx',
    );
    assert.equal(gotoTimeout.state.closed, true);

    const realDateNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    try {
      const sharedBudget = makeFakePage({
        gotoImpl: async () => {
          fakeNow += 900;
        },
        waitForSelectorImpl: async () => {
          fakeNow += 50;
        },
      });
      let observedRemaining = 0;
      const result = await withPopupPage(
        makeFakeContext(sharedBudget.page),
        'https://access.doorking.com/SessionLog.aspx',
        '#grdSessionLog',
        async (_popup, remainingMs) => {
          observedRemaining = remainingMs();
          return 'ok';
        },
        { deadlineAt: fakeNow + 1000 },
      );
      assert.equal(result, 'ok');
      assert.equal(observedRemaining, 50);
      assert.equal(sharedBudget.state.closed, true);
    } finally {
      Date.now = realDateNow;
    }
  });

  test('withCleanup preserves primary error when cleanup also throws', async () => {
    const primary = new DkCloudSessionExpiredError('primary failure');
    await assert.rejects(
      () =>
        withCleanup(
          async () => {
            throw primary;
          },
          async () => {
            throw new Error('cleanup failure');
          },
        ),
      (err: unknown) => err === primary,
    );
  });
});

describe('W-26: DkCloudConflictError shape', () => {
  test('DkCloudConflictError keeps activeSendSlots under CLOUD_STATE_CONFLICT', () => {
    const err = new DkCloudConflictError('active schedules', { activeSendSlots: ['A', 'C'] });
    assert.equal(err.code, 'CLOUD_STATE_CONFLICT');
    assert.equal(err.statusCode, 409);
    assert.deepEqual(err.activeSendSlots, ['A', 'C']);
    assert.equal('bindingMismatch' in err, false);
  });
});

describe('Bounded context, route, and page creation', () => {
  test('createContext times out stalled newContext and closes late-resolved context', async () => {
    const resolveContext = Promise.withResolvers<BrowserContext>();
    const lateClosed = Promise.withResolvers<void>();
    let wedgedCalled = false;
    const fakeBrowser = {
      newContext: () => resolveContext.promise,
    } as unknown as Browser;

    await assert.rejects(
      () =>
        DoorKingSession.createContext(fakeBrowser, {
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 30,
          onBrowserWedged: () => {
            wedgedCalled = true;
          },
        }),
      DkCloudTimeoutError,
    );
    assert.equal(wedgedCalled, true);

    resolveContext.resolve({
      close: async () => {
        lateClosed.resolve();
      },
    } as unknown as BrowserContext);
    await lateClosed.promise;
  });

  test('createContext times out stalled route installation and closes context', async () => {
    let contextClosed = false;
    const fakeContext = {
      route: () => new Promise<void>(() => {}),
      close: async () => {
        contextClosed = true;
      },
    } as unknown as BrowserContext;
    const fakeBrowser = {
      newContext: async () => fakeContext,
    } as unknown as Browser;

    await assert.rejects(
      () =>
        DoorKingSession.createContext(fakeBrowser, {
          baseUrl: 'https://access.doorking.com',
          timeoutMs: 30,
        }),
      DkCloudTimeoutError,
    );
    assert.equal(contextClosed, true);
  });

  test('createContext reports wedged browser when context close times out after failed route', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let wedged = false;
    const closeStarted = Promise.withResolvers<void>();
    const fakeContext = {
      route: async () => {
        throw new Error('route failed');
      },
      close: () => {
        closeStarted.resolve();
        return new Promise<void>(() => {});
      },
    } as unknown as BrowserContext;
    const fakeBrowser = {
      newContext: async () => fakeContext,
    } as unknown as Browser;

    const pending = DoorKingSession.createContext(fakeBrowser, {
      baseUrl: 'https://access.doorking.com',
      timeoutMs: 50,
      onBrowserWedged: () => {
        wedged = true;
      },
    });
    const assertion = assert.rejects(() => pending, /route failed/);
    await closeStarted.promise;
    t.mock.timers.tick(10_001);
    await assertion;
    assert.equal(wedged, true);
  });

  test('loginOnContext and withPopupPage time out stalled newPage and close late-resolved page', async () => {
    for (const mode of ['login', 'popup'] as const) {
      const resolvePage = Promise.withResolvers<Page>();
      const lateClosed = Promise.withResolvers<void>();
      const fakeContext = {
        newPage: () => resolvePage.promise,
        close: async () => undefined,
      } as unknown as BrowserContext;

      if (mode === 'login') {
        await assert.rejects(
          () =>
            DoorKingSession.loginOnContext(fakeContext, {
              username: 'u1',
              password: 'pw',
              browser: {} as Browser,
              timeoutMs: 30,
            }),
          DkCloudTimeoutError,
        );
      } else {
        await assert.rejects(
          () =>
            withPopupPage(
              fakeContext,
              'https://access.doorking.com/SessionLog.aspx',
              '#grdSessionLog',
              async () => 'never',
              { timeoutMs: 30 },
            ),
          DkCloudTimeoutError,
        );
      }

      const latePage = {
        close: async () => {
          lateClosed.resolve();
        },
        isClosed: () => false,
        url: () => 'https://access.doorking.com/',
      } as unknown as Page;
      resolvePage.resolve(latePage);
      await lateClosed.promise;
    }
  });
});
