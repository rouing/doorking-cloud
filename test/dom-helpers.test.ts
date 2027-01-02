/**
 * @module test/dom-helpers
 * Unit and real headless Chromium tests for DOM helpers, session caching,
 * route/host fencing, and defects D-03..D-08, D-10, D-11, D-20, D-21,
 * plus Wave 1 Round 1 regressions (W-4, W-6, W-10, W-13, W-15, W-16, W-23, W-28).
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import type { Browser } from 'playwright-core';
import {
  NO_FIELD_FINAL_CHECK,
  assertPostBackAccepted,
  cellBoolean,
  clearUpdateWarning,
  dispatchWrite,
  escapeCssAttrValue,
  isPageUnusable,
  navigateTree,
  readControls,
  readOnclickConfirmText,
  readSelectLabels,
  readWebDataGrid,
  reloadEntrySystemsPage,
  selectGridRowByKey,
  setCheckboxValue,
  setGridCheckboxCell,
  setInputValue,
  setSelectByLabel,
  waitForAsyncPostBack,
  withPopupPage,
  writeFormControl,
} from '../src/sdk/dom-helpers.ts';
import { getEntrySystems } from '../src/sdk/entry-systems.ts';
import {
  DkCloudIncompleteReadError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import { DoorKingSession } from '../src/sdk/session.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalServer,
} from './fixtures/mock-portal.ts';
import { PRODUCTION_PORTAL_CONTRACT } from '../src/sdk/portal-contract.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';

describe('dom-helpers & session (D-03..D-08, D-10, D-11, D-20, D-21)', () => {
  let portal: MockPortalServer;
  let browser: Browser;

  before(async () => {
    portal = await startMockPortal();
    browser = await launchTestBrowser();
  });

  after(async () => {
    await browser.close();
    await portal.close();
  });

  test('pure CSS attribute escaper handles quotes and backslashes', () => {
    assert.equal(escapeCssAttrValue(`a"b\\c`), `a\\"b\\\\c`);
  });

  test('D-04: waitForAsyncPostBack fails closed when PageRequestManager is absent', async () => {
    const context = await DoorKingSession.createContext(browser, { baseUrl: portal.baseUrl });
    const page = await context.newPage();
    try {
      await page.setContent('<html><body><div id="ok">no prm</div></body></html>');
      await assert.rejects(() => waitForAsyncPostBack(page, async () => {}), DkCloudTransportError);
      await page.setContent('<html><body><input id="body_txtUserID" /></body></html>');
      await assert.rejects(
        () => waitForAsyncPostBack(page, async () => {}),
        DkCloudSessionExpiredError,
      );
    } finally {
      await context.close();
    }
  });

  test('D-05: waitForAsyncPostBack rejects destroyed context on login redirect', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await assert.rejects(
        () =>
          waitForAsyncPostBack(
            page,
            async () => {
              await page.goto(`${portal.baseUrl}/`, { waitUntil: 'domcontentloaded' });
            },
            { timeoutMs: 3000, allowRedirect: true },
          ),
        DkCloudSessionExpiredError,
      );
    } finally {
      await session.close();
    }
  });

  test('D-06: concurrent waitForAsyncPostBack calls serialize without slot collisions', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      const order: string[] = [];
      await Promise.all([
        waitForAsyncPostBack(page, async () => {
          order.push('start-1');
          await page.evaluate(() => window.__fireEndRequest?.(null, 40));
        }).then(() => order.push('end-1')),
        waitForAsyncPostBack(page, async () => {
          order.push('start-2');
          await page.evaluate(() => window.__fireEndRequest?.(null, 5));
        }).then(() => order.push('end-2')),
      ]);
      assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
    } finally {
      await session.close();
    }
  });

  test('D-07: assertPostBackAccepted rejects Page_IsValid=false, accepts only contracted success text regardless of colour, and leaves unknown text indeterminate', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        window.Page_IsValid = false;
        window.Page_Validators = [{ isvalid: false, errormessage: 'Directory code required.' }];
      });
      await assert.rejects(() => assertPostBackAccepted(page), /Directory code required/);

      // Any unknown non-empty message is indeterminate (DkCloudTransportError), never refused-without-effect.
      await page.evaluate(() => {
        window.Page_IsValid = true;
        window.Page_Validators = [];
        const msg = document.getElementById('lblMsg');
        if (msg) {
          msg.textContent = 'Error: duplicate directory code';
        }
      });
      await assert.rejects(() => assertPostBackAccepted(page), DkCloudTransportError);

      // Contracted success text is accepted even when rendered in red error styling.
      await page.evaluate(() => {
        const msg = document.getElementById('lblMsg');
        if (msg) {
          msg.style.color = 'rgb(255, 0, 0)';
          msg.className = 'error';
          msg.textContent = 'Resident Saved';
        }
      });
      await assertPostBackAccepted(page, undefined, {
        selector: '#lblMsg',
        text: 'Resident Saved',
      });

      // Without a matching contract value, even 'Resident Saved' stays indeterminate.
      await assert.rejects(
        () => assertPostBackAccepted(page, undefined, null),
        DkCloudTransportError,
      );

      // Empty label is accepted.
      await page.evaluate(() => {
        const msg = document.getElementById('lblMsg');
        if (msg) {
          msg.textContent = '';
        }
      });
      await assertPostBackAccepted(page);
    } finally {
      await session.close();
    }
  });

  test('readWebDataGrid accepts only exact unbound-empty shape when opted in and rejects partial shapes', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const table = document.createElement('table');
        table.id = 'grdEmptyTest';
        document.body.appendChild(table);
        const win = window as unknown as { __grids: Record<string, unknown> };
        win.__grids.grdEmptyTest = {
          get_columns: () => ({ get_length: () => 0, get_column: () => null }),
          get_rows: () => ({ get_length: () => -1, get_row: () => null }),
          get_behaviors: () => ({ get_paging: () => null }),
        };
      });
      const rows = await readWebDataGrid(page, 'grdEmptyTest', {
        columns: ['Device'],
        allowUnboundEmpty: true,
      });
      assert.deepEqual(rows, []);
      await assert.rejects(
        () => readWebDataGrid(page, 'grdEmptyTest', { columns: ['Device'] }),
        DkCloudIncompleteReadError,
      );

      // Partial shape (0 cols, 0 rows) is refused even with allowUnboundEmpty.
      await page.evaluate(() => {
        const win = window as unknown as { __grids: Record<string, unknown> };
        win.__grids.grdEmptyTest = {
          get_columns: () => ({ get_length: () => 0, get_column: () => null }),
          get_rows: () => ({ get_length: () => 0, get_row: () => null }),
          get_behaviors: () => ({ get_paging: () => null }),
        };
      });
      await assert.rejects(
        () =>
          readWebDataGrid(page, 'grdEmptyTest', { columns: ['Device'], allowUnboundEmpty: true }),
        DkCloudIncompleteReadError,
      );
    } finally {
      await session.close();
    }
  });

  test('D-08: dispatchWrite detaches dialog listener and rejects unexpected alerts', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnAlerting';
        btn.textContent = 'Alert';
        btn.onclick = () => {
          alert('Validation rejected!');
        };
        document.body.appendChild(btn);
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnAlerting') },
            {
              action: 'alerting button',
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
      // Dispatch evidence is never withdrawn.
      assert.equal(dispatched, 1);

      let seenAfter = 0;
      const probe = (d: { dismiss(): Promise<void> }): void => {
        seenAfter += 1;
        void d.dismiss();
      };
      page.once('dialog', probe);
      await page.evaluate(() => confirm('Check listener detached'));
      assert.equal(seenAfter, 1);

      await withPopupPage(
        session.getContext(),
        `${portal.baseUrl}/Relays.aspx`,
        '#btnSave',
        async (popup) => {
          let popupDialogObserved = false;
          popup.once('dialog', (d) => {
            popupDialogObserved = true;
            void d.dismiss();
          });
          await popup.evaluate(() => confirm('Popup dialog should reach caller listener'));
          assert.equal(popupDialogObserved, true);
        },
      );
    } finally {
      await session.close();
    }
  });

  test('D-10: readWebDataGrid fails closed when grid is missing', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await assert.rejects(
        () => readWebDataGrid(session.getPage(), 'grdDoesNotExist', { columns: ['ID'] }),
        DkCloudIncompleteReadError,
      );
    } finally {
      await session.close();
    }
  });

  test('missing required grid column fails closed', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await assert.rejects(
        () =>
          readWebDataGrid(page, 'grdEntrySystemList', {
            columns: ['ID', 'DoesNotExistCol'],
          }),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.code === 'CLOUD_INCOMPLETE_READ' &&
          /DoesNotExistCol/.test(err.message),
      );
      // Unknown columns also return null cells from mock-portal grids.
      const isNullCell = await page.evaluate(() => {
        const grid = window.$find?.('grdEntrySystemList');
        return grid?.get_rows().get_row(0).get_cellByColumnKey('UnknownCol') === null;
      });
      assert.equal(isNullCell, true);
      assert.equal(cellBoolean(true, 'grdDataTransferSched', 'Enabled'), true);
      assert.throws(
        () => cellBoolean('true', 'grdDataTransferSched', 'Enabled'),
        DkCloudIncompleteReadError,
      );
      assert.throws(
        () => cellBoolean(null, 'grdDataTransferSched', 'Enabled'),
        DkCloudIncompleteReadError,
      );
    } finally {
      await session.close();
    }
  });

  test('alert after an accepted delete keeps the step indeterminate', async () => {
    portal.state.postDeleteAlert = 'Record deleted.';
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await navigateTree(page, 'Resident', '10001');
      await selectGridRowByKey(
        page,
        'tc_tpResidents_grdResidents',
        { kind: 'column', name: 'ID' },
        'r1',
      );

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#tc_tpResidents_btn_Resident_Delete') },
            {
              action: 'delete resident with post-delete alert',
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 5_000,
              confirmText: SYNTHETIC_PORTAL_CONTRACT.deleteConfirmTexts.resident ?? undefined,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudValidationError,
      );
      assert.equal(dispatched, 1);
      const remaining = await readWebDataGrid(page, 'tc_tpResidents_grdResidents', {
        columns: ['ID'],
      });
      assert.equal(
        remaining.some((row) => row.ID === 'r1'),
        false,
      );
    } finally {
      portal.state.postDeleteAlert = undefined;
      await session.close();
    }
  });

  test('dismissed confirm fails fast with DkCloudValidationError and keeps evidence', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnConfirmClean';
        btn.textContent = 'Delete Clean';
        btn.onclick = () => {
          confirm('Wrong prompt');
        };
        document.body.appendChild(btn);
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnConfirmClean') },
            {
              action: 'clean dismissed confirm',
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 5_000,
              confirmText: 'Expected prompt',
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudValidationError,
      );
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('D-11: selectGridRowByKey safely escapes special data-rowkey characters', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await navigateTree(page, 'Resident', '10001');
      const specialKey = `rk'1"2\\3]`;
      await selectGridRowByKey(
        page,
        'tc_tpResidents_grdResidents',
        { kind: 'column', name: 'ID' },
        specialKey,
      );
      const selected = await page.evaluate(() => window.__selectedOwner);
      assert.equal(selected, 'special');
    } finally {
      await session.close();
    }
  });

  test('D-20 & D-21: getSessionContext caches metadata and close respects ownsBrowser', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const first = await session.getSessionContext();
    await session.getPage().evaluate(() => {
      const el = document.getElementById('hdnTimezone') as HTMLInputElement | null;
      if (el) {
        el.value = 'PST';
      }
    });
    const cached = await session.getSessionContext();
    assert.equal(cached.timezone, first.timezone);
    const refreshed = await session.getSessionContext(true);
    assert.equal(refreshed.timezone, 'PST');

    await session.close();
    assert.equal(browser.isConnected(), true);
  });

  test('route fence allows portal origin + jQuery CDN and aborts telemetry', async () => {
    const context = await DoorKingSession.createContext(browser, { baseUrl: portal.baseUrl });
    try {
      const page = await context.newPage();
      await assert.rejects(() =>
        page.evaluate(() => fetch('https://api.livechatinc.com/v3.6/customer/action')),
      );
      await assert.rejects(() => page.evaluate(() => fetch('https://example.invalid/asset.js')));
    } finally {
      await context.close();
    }
  });

  test('W-6: --host-resolver-rules blocks 302 redirects to 127.0.0.2 and localhost', async () => {
    let offOriginHits = 0;
    const targetServer = http.createServer((_req, res) => {
      offOriginHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('should-not-be-reached');
    });
    const { promise: targetReady, resolve: resolveTarget } = Promise.withResolvers<void>();
    targetServer.listen(0, '127.0.0.2', () => resolveTarget());
    await targetReady;
    const targetPort = (targetServer.address() as AddressInfo).port;

    let redirectLocation = `http://127.0.0.2:${targetPort}/secret`;
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: redirectLocation });
      res.end();
    });
    const { promise: redirReady, resolve: resolveRedir } = Promise.withResolvers<void>();
    redirectServer.listen(0, '127.0.0.1', () => resolveRedir());
    await redirReady;
    const redirBaseUrl = `http://127.0.0.1:${(redirectServer.address() as AddressInfo).port}`;

    const fencedBrowser = await DoorKingSession.launchBrowser({ baseUrl: redirBaseUrl });
    const context = await DoorKingSession.createContext(fencedBrowser, { baseUrl: redirBaseUrl });
    const page = await context.newPage();
    try {
      await assert.rejects(
        () => page.goto(`${redirBaseUrl}/bounce`, { timeout: 5000 }),
        /ERR_NAME_NOT_RESOLVED/,
      );
      redirectLocation = `http://localhost:${targetPort}/secret`;
      await assert.rejects(
        () => page.goto(`${redirBaseUrl}/bounce`, { timeout: 5000 }),
        /ERR_NAME_NOT_RESOLVED/,
      );
      assert.equal(offOriginHits, 0);
    } finally {
      await context.close();
      await fencedBrowser.close();
      const redirClosed = Promise.withResolvers<void>();
      redirectServer.close(() => redirClosed.resolve());
      const targetClosed = Promise.withResolvers<void>();
      targetServer.close(() => targetClosed.resolve());
      await Promise.all([redirClosed.promise, targetClosed.promise]);
    }
  });

  test('W-4: selectGridRowByKey matches explicit keyColumn when ID and Device collide', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const tbody = document.createElement('tbody');
        tbody.setAttribute('data-ig', 'x:coll|mkr:rows');
        tbody.innerHTML =
          '<tr data-rowkey="1"><td onclick="document.body.dataset.clicked=\'wrong\'; window.__fireEndRequest(null);">Row1</td></tr>' +
          '<tr data-rowkey="2"><td onclick="document.body.dataset.clicked=\'right\'; window.__fireEndRequest(null);">Row2</td></tr>';
        const table = document.createElement('table');
        table.id = 'grdCollide';
        table.appendChild(tbody);
        document.body.appendChild(table);
        const trs = tbody.querySelectorAll('tr');
        const rows = [
          { ID: '70001', Device: '70002', el: trs[0] },
          { ID: '70002', Device: '99999', el: trs[1] },
        ];
        const origFind = window.$find;
        window.$find = (id: string) => {
          if (id !== 'grdCollide') {
            return origFind?.(id) ?? null;
          }
          return {
            get_columns: () => ({
              get_length: () => 2,
              get_column: (idx: number) => ({
                get_key: () => (idx === 0 ? 'ID' : 'Device'),
                get_headerText: () => '',
                get_hidden: () => false,
              }),
            }),
            get_rows: () => ({
              get_length: () => rows.length,
              get_row: (r: number) => {
                const entry = rows[r];
                return {
                  get_dataKey: () => [entry?.ID ?? ''],
                  get_element: () => entry?.el as HTMLElement,
                  get_cellByColumnKey: (k: string) => ({
                    get_value: () => (k === 'ID' ? entry?.ID : entry?.Device),
                    set_value: () => undefined,
                  }),
                };
              },
            }),
            get_behaviors: () => ({}),
          };
        };
      });
      await selectGridRowByKey(page, 'grdCollide', { kind: 'column', name: 'ID' }, '70002');
      assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'right');
    } finally {
      await session.close();
    }
  });

  test('W-13: dispatchWrite does not click or call onDispatch when button enables after deadline', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnLate';
        btn.disabled = true;
        btn.textContent = 'Save';
        btn.onclick = () => {
          document.body.dataset.lateClicked = String(
            Number(document.body.dataset.lateClicked ?? '0') + 1,
          );
          window.__fireEndRequest?.(null);
        };
        document.body.appendChild(btn);
        // Real timer exercises Playwright's wall-clock actionability timeout against deadlineAt.
        setTimeout(() => {
          btn.disabled = false;
        }, 250);
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnLate') },
            {
              action: 'late button save',
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 5_000,
              deadlineAt: Date.now() + 80,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      await page.waitForSelector('#btnLate:not([disabled])', { timeout: 2000 });
      assert.equal(dispatched, 0);
      assert.equal(await page.evaluate(() => Number(document.body.dataset.lateClicked ?? '0')), 0);
    } finally {
      await session.close();
    }
  });

  test('W-16: dispatchWrite fails fast with DkCloudValidationError when Page_IsValid is false and keeps evidence', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnInvalidSave';
        btn.textContent = 'Save';
        btn.onclick = () => {
          window.Page_IsValid = false;
          window.Page_Validators = [{ isvalid: false, errormessage: 'Name required.' }];
        };
        document.body.appendChild(btn);
      });
      let dispatched = 0;
      const started = Date.now();
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnInvalidSave') },
            {
              action: 'invalid save',
              startTimeoutMs: 10_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 10_000,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        (err: unknown) =>
          err instanceof DkCloudValidationError && /Name required/.test(err.message),
      );
      assert.ok(Date.now() - started < 3000);
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('W-10, W-15, W-23, W-28: refresh, navigated outcome, and onclick confirm reading', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await reloadEntrySystemsPage(page, portal.baseUrl, {
        timeoutMs: session.timeoutMs,
      });
      assert.equal(
        await page.evaluate(() => Boolean(document.querySelector('#grdEntrySystemList'))),
        true,
      );
      await session.ensureAuthenticated();

      await navigateTree(page, 'Resident', '10001');
      const confirmText = await readOnclickConfirmText(
        page.locator('#tc_tpResidents_btn_Resident_Delete'),
      );
      assert.equal(confirmText, SYNTHETIC_PORTAL_CONTRACT.deleteConfirmTexts.resident);

      const outcome = await waitForAsyncPostBack(
        page,
        async () => {
          await page.goto(`${portal.baseUrl}/Relays.aspx`, { waitUntil: 'domcontentloaded' });
        },
        { timeoutMs: 3000, allowRedirect: true },
      );
      assert.equal(outcome, 'navigated');
    } finally {
      await session.close();
    }
  });

  test('Y-3: paged mock grid reads all pages and rejects stalled last page', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        window.__registerGrid?.(
          'grdPagedTest',
          ['EntrySystemID', 'SendNow'],
          [
            { EntrySystemID: '10001', SendNow: false },
            { EntrySystemID: '10002', SendNow: true },
            { EntrySystemID: '10003', SendNow: false },
          ],
          { pageSize: 1, initialPage: 1 },
        );
      });
      const all = await readWebDataGrid(page, 'grdPagedTest', {
        columns: ['EntrySystemID', 'SendNow'],
        allPages: true,
      });
      assert.deepEqual(
        all.map((r) => r.EntrySystemID),
        ['10001', '10002', '10003'],
      );

      await page.evaluate(() => {
        window.__registerGrid?.(
          'grdPagedStall',
          ['EntrySystemID', 'SendNow'],
          [
            { EntrySystemID: '10001', SendNow: false },
            { EntrySystemID: '10002', SendNow: false },
            { EntrySystemID: '10003', SendNow: true },
          ],
          { pageSize: 1, stalledLastPage: true },
        );
      });
      await assert.rejects(
        () =>
          readWebDataGrid(page, 'grdPagedStall', {
            columns: ['EntrySystemID', 'SendNow'],
            allPages: true,
          }),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'page_index_mismatch' &&
          err.details?.requestedPageIndex === 2 &&
          err.details?.actualPageIndex === 1,
      );
      await assert.rejects(
        () =>
          setGridCheckboxCell(
            page,
            'grdPagedStall',
            { kind: 'column', name: 'EntrySystemID' },
            '10001',
            'SendNow',
            true,
          ),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'page_index_mismatch',
      );
    } finally {
      await session.close();
    }
  });

  test('Y-4: dispatchWrite rejects uncorrelated endRequest and keeps evidence indeterminate', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnUncorrelated';
        btn.textContent = 'Save';
        btn.onclick = () => {
          // Simulate an earlier request completing without beginRequest firing after arming.
          setTimeout(() => {
            const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
              __fire(err: string | null): void;
            };
            prm.__fire(null);
          }, 10);
        };
        document.body.appendChild(btn);
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnUncorrelated') },
            {
              action: 'uncorrelated save',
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
          err instanceof DkCloudTransportError && err.details?.reason === 'uncorrelated_postback',
      );
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('R4-2: ignores blur-triggered unrelated postback and refuses write when begin tracking is absent', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const input = document.createElement('input');
        input.id = 'txtBlurTrigger';
        document.body.appendChild(input);

        const btn = document.createElement('button');
        btn.id = 'btnNoOpSave';
        btn.textContent = 'Save';
        btn.onclick = () => {
          // Real browser event timing inside Chromium simulates an unrelated input blur postback while Save sends nothing.
          const otherReq = { kind: 'blur' };
          setTimeout(() => {
            window.__fireBeginRequest?.(input, otherReq);
          }, 5);
          setTimeout(() => {
            const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
              __fire(err: string | null, req: object): void;
            };
            prm.__fire(null, otherReq);
          }, 25);
        };
        document.body.appendChild(btn);
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnNoOpSave') },
            {
              action: 'no-op save after blur postback',
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 250,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);

      // Timed-out page is marked unusable; subsequent sub-cases use fresh sessions.
      const descSession = await openMockSession(browser, portal.baseUrl);
      try {
        const descPage = descSession.getPage();
        // A descendant editor inside a grid firing begin/end must NOT confirm a no-op grid commit.
        await descPage.evaluate(() => {
          const grid = document.createElement('table');
          grid.id = 'grdDescendantBlur';
          const child = document.createElement('input');
          child.id = 'txtCellEditor';
          grid.appendChild(child);
          document.body.appendChild(grid);
          const origFind = window.$find;
          const fakeGrid = {
            get_columns: () => ({
              get_length: () => 0,
              get_column: () => ({
                get_key: () => '',
                get_headerText: () => '',
                get_hidden: () => false,
              }),
            }),
            get_rows: () => ({
              get_length: () => 0,
              get_row: () => ({
                get_dataKey: () => [],
                get_element: () => document.body,
                get_cellByColumnKey: () => null,
              }),
            }),
            get_behaviors: () => ({
              get_paging: () => null,
              get_editingCore: () => ({
                commit: () => {
                  const childReq = { kind: 'cell-blur' };
                  // Real browser timing simulates a child cell editor blur postback while commit sends nothing.
                  setTimeout(() => {
                    window.__fireBeginRequest?.(child, childReq);
                  }, 5);
                  setTimeout(() => {
                    const prm =
                      window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
                        __fire(err: string | null, req: object): void;
                      };
                    prm.__fire(null, childReq);
                  }, 25);
                },
              }),
            }),
          };
          window.$find = (id: string) =>
            id === 'grdDescendantBlur' ? fakeGrid : (origFind?.(id) ?? null);
        });
        dispatched = 0;
        await assert.rejects(
          () =>
            dispatchWrite(
              descPage,
              { kind: 'commit', gridId: 'grdDescendantBlur' },
              {
                action: 'no-op grid commit with child editor blur',
                startTimeoutMs: 5_000,
                expectedSuccessMessage: { selector: '#lblMsg', text: '' },
                finalCheck: NO_FIELD_FINAL_CHECK,
                answerTimeoutMs: 250,
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          DkCloudTimeoutError,
        );
        assert.equal(dispatched, 1);
      } finally {
        await descSession.close();
      }

      // Missing add_beginRequest must refuse to arm BEFORE clicking or calling onDispatch.
      const noBeginSession = await openMockSession(browser, portal.baseUrl);
      try {
        const noBeginPage = noBeginSession.getPage();
        await noBeginPage.evaluate(() => {
          const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
            add_beginRequest?: unknown;
            remove_beginRequest?: unknown;
          };
          delete prm.add_beginRequest;
          delete prm.remove_beginRequest;
          const btn = document.createElement('button');
          btn.id = 'btnNoBeginTrack';
          btn.textContent = 'Save';
          btn.onclick = () => {
            document.body.dataset.noBeginClicked = 'true';
          };
          document.body.appendChild(btn);
        });
        dispatched = 0;
        await assert.rejects(
          () =>
            dispatchWrite(
              noBeginPage,
              { kind: 'click', locator: noBeginPage.locator('#btnNoBeginTrack') },
              {
                action: 'save without beginRequest tracking',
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
            err instanceof DkCloudTransportError &&
            err.details?.reason === 'begin_tracking_unavailable',
        );
        assert.equal(dispatched, 0);
        assert.equal(
          await noBeginPage.evaluate(() => document.body.dataset.noBeginClicked ?? ''),
          '',
        );
      } finally {
        await noBeginSession.close();
      }
    } finally {
      await session.close();
    }
  });

  test('R4-2 dispatch evidence retention: foreign, null, or unreadable begin retains dispatch on dismissed confirm and Page_IsValid=false', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const other = document.createElement('input');
        other.id = 'txtOtherSource';
        document.body.appendChild(other);

        const addBtn = (id: string, onClick: () => void): void => {
          const btn = document.createElement('button');
          btn.id = id;
          btn.textContent = id;
          btn.onclick = onClick;
          document.body.appendChild(btn);
        };

        // 1. Dismissed confirm after foreign begin.
        addBtn('btnConfirmForeign', () => {
          window.__fireBeginRequest?.(other, { kind: 'foreign' });
          confirm('Wrong prompt');
        });
        // 2. Dismissed confirm after null-source begin.
        addBtn('btnConfirmNull', () => {
          window.__fireBeginRequest?.(null, { kind: 'null-src' });
          confirm('Wrong prompt');
        });
        // 3. Page_IsValid=false after foreign begin.
        addBtn('btnInvalidForeign', () => {
          window.__fireBeginRequest?.(other, { kind: 'foreign' });
          window.Page_IsValid = false;
          window.Page_Validators = [{ isvalid: false, errormessage: 'Invalid field.' }];
        });
        // 4. Page_IsValid=false after null-source begin.
        addBtn('btnInvalidNull', () => {
          window.__fireBeginRequest?.(null, { kind: 'null-src' });
          window.Page_IsValid = false;
          window.Page_Validators = [{ isvalid: false, errormessage: 'Invalid field.' }];
        });
        // 5. Our begin + other end ignored until our end arrives and confirms.
        addBtn('btnOurBeginOtherEnd', () => {
          const self = document.getElementById('btnOurBeginOtherEnd');
          const ownReq = { kind: 'ours' };
          const foreignReq = { kind: 'stray' };
          window.__fireBeginRequest?.(self, ownReq);
          // Real browser timer simulates a stray endRequest arriving before our own completion.
          const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
            __fire(err: string | null, req: object, aborted?: boolean): void;
          };
          setTimeout(() => prm.__fire(null, foreignReq, false), 5);
          setTimeout(() => prm.__fire(null, ownReq, false), 20);
        });
        // 6. Our begin + aborted endRequest (null error, get_aborted() === true).
        addBtn('btnAbortedEnd', () => {
          const self = document.getElementById('btnAbortedEnd');
          window.__fireEndRequest?.(null, 5, self, { kind: 'aborted' }, true);
        });
      });

      const assertIndeterminate = async (
        selector: string,
        confirmText: string | undefined,
        errCheck: (err: unknown) => boolean,
      ): Promise<void> => {
        let dispatched = 0;
        await assert.rejects(
          () =>
            dispatchWrite(
              page,
              { kind: 'click', locator: page.locator(selector) },
              {
                action: selector,
                startTimeoutMs: 5_000,
                expectedSuccessMessage: { selector: '#lblMsg', text: '' },
                finalCheck: NO_FIELD_FINAL_CHECK,
                answerTimeoutMs: 500,
                confirmText,
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          errCheck,
        );
        assert.equal(dispatched, 1, `${selector} dispatched`);
      };

      await assertIndeterminate(
        '#btnConfirmForeign',
        'Expected',
        (e) => e instanceof DkCloudValidationError,
      );
      await assertIndeterminate(
        '#btnConfirmNull',
        'Expected',
        (e) => e instanceof DkCloudValidationError,
      );
      await page.evaluate(() => {
        window.Page_IsValid = true;
        window.Page_Validators = [];
      });
      await assertIndeterminate(
        '#btnInvalidForeign',
        undefined,
        (e) => e instanceof DkCloudValidationError,
      );
      await page.evaluate(() => {
        window.Page_IsValid = true;
        window.Page_Validators = [];
      });
      await assertIndeterminate(
        '#btnInvalidNull',
        undefined,
        (e) => e instanceof DkCloudValidationError,
      );
      await page.evaluate(() => {
        window.Page_IsValid = true;
        window.Page_Validators = [];
      });

      // Our begin + stray foreign end ignored until our own end confirms.
      const outcome = await dispatchWrite(
        page,
        { kind: 'click', locator: page.locator('#btnOurBeginOtherEnd') },
        {
          action: 'our begin with stray end',
          startTimeoutMs: 5_000,
          expectedSuccessMessage: { selector: '#lblMsg', text: '' },
          finalCheck: NO_FIELD_FINAL_CHECK,
          answerTimeoutMs: 500,
        },
      );
      assert.equal(outcome, 'postback');

      // Our begin + aborted endRequest stays indeterminate.
      await assertIndeterminate(
        '#btnAbortedEnd',
        undefined,
        (e) => e instanceof DkCloudTransportError && e.details?.reason === 'postback_aborted',
      );
    } finally {
      await session.close();
    }
  });

  test('R4-2 unreadable begin and missing get_aborted stay indeterminate via wrapped PRM', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
          add_beginRequest(fn: (s: unknown, a: unknown) => void): void;
          remove_beginRequest(fn: unknown): void;
          add_endRequest(fn: (s: unknown, a: unknown) => void): void;
          remove_endRequest(fn: unknown): void;
        };
        const beginFns: Array<(s: unknown, a: unknown) => void> = [];
        const endFns: Array<(s: unknown, a: unknown) => void> = [];
        const origAddBegin = prm.add_beginRequest.bind(prm);
        const origRemBegin = prm.remove_beginRequest.bind(prm);
        const origAddEnd = prm.add_endRequest.bind(prm);
        const origRemEnd = prm.remove_endRequest.bind(prm);
        prm.add_beginRequest = (fn) => {
          beginFns.push(fn);
          origAddBegin(fn);
        };
        prm.remove_beginRequest = (fn) => {
          const idx = beginFns.indexOf(fn as (s: unknown, a: unknown) => void);
          if (idx >= 0) beginFns.splice(idx, 1);
          origRemBegin(fn);
        };
        prm.add_endRequest = (fn) => {
          endFns.push(fn);
          origAddEnd(fn);
        };
        prm.remove_endRequest = (fn) => {
          const idx = endFns.indexOf(fn as (s: unknown, a: unknown) => void);
          if (idx >= 0) endFns.splice(idx, 1);
          origRemEnd(fn);
        };

        const btnMalformed = document.createElement('button');
        btnMalformed.id = 'btnMalformedBegin';
        btnMalformed.onclick = () => {
          for (const fn of beginFns.slice()) fn(prm, {});
        };
        document.body.appendChild(btnMalformed);

        const btnMalformedConfirm = document.createElement('button');
        btnMalformedConfirm.id = 'btnMalformedConfirm';
        btnMalformedConfirm.onclick = () => {
          for (const fn of beginFns.slice()) fn(prm, {});
          confirm('Wrong prompt');
        };
        document.body.appendChild(btnMalformedConfirm);

        const btnNoAborted = document.createElement('button');
        btnNoAborted.id = 'btnNoGetAborted';
        btnNoAborted.onclick = () => {
          const req = { kind: 'no-aborted' };
          for (const fn of beginFns.slice()) {
            fn(prm, {
              get_postBackElement: () => btnNoAborted,
              get_request: () => req,
            });
          }
          // Real browser timer fires endRequest missing get_aborted().
          setTimeout(() => {
            for (const fn of endFns.slice()) {
              fn(prm, {
                get_error: () => null,
                set_errorHandled: () => {},
                get_response: () => ({ get_webRequest: () => req }),
              });
            }
          }, 5);
        };
        document.body.appendChild(btnNoAborted);
      });

      for (const [selector, confirmText, check] of [
        [
          '#btnMalformedBegin',
          undefined,
          (e: unknown) =>
            e instanceof DkCloudTransportError && e.details?.reason === 'uncorrelated_postback',
        ],
        [
          '#btnMalformedConfirm',
          'Expected',
          (e: unknown) => e instanceof DkCloudTransportError || e instanceof DkCloudValidationError,
        ],
        [
          '#btnNoGetAborted',
          undefined,
          (e: unknown) =>
            e instanceof DkCloudTransportError && e.details?.reason === 'missing_aborted_state',
        ],
      ] as const) {
        let dispatched = 0;
        await assert.rejects(
          () =>
            dispatchWrite(
              page,
              { kind: 'click', locator: page.locator(selector) },
              {
                action: selector,
                startTimeoutMs: 5_000,
                expectedSuccessMessage: { selector: '#lblMsg', text: '' },
                finalCheck: NO_FIELD_FINAL_CHECK,
                answerTimeoutMs: 500,
                confirmText,
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          check,
        );
        assert.equal(dispatched, 1, selector);
      }
    } finally {
      await session.close();
    }
  });

  test('item 3: noWaitAfter separates click initiation from slow full-page navigation response', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    try {
      const page = session.getPage();
      let navHits = 0;
      await context.route('**/SlowNavDone.aspx', async (route) => {
        navHits += 1;
        // Delay server response beyond click deadlineAt (600ms) while staying under 5s settle budget.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 800);
        });
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!DOCTYPE html><html><body><div id="lblMsg">Navigation complete</div></body></html>',
        });
      });

      const addNavBtn = async (id: string): Promise<void> => {
        await page.evaluate((btnId: string) => {
          const btn = document.createElement('button');
          btn.id = btnId;
          btn.textContent = 'Send';
          btn.onclick = () => {
            document.body.dataset.navClickCount = String(
              Number(document.body.dataset.navClickCount ?? '0') + 1,
            );
            location.href = '/SlowNavDone.aspx';
          };
          document.body.appendChild(btn);
        }, id);
      };

      // Case 1: click deadline 600ms, navigation answered after 800ms, settlement 5s -> success, 1 click.
      await addNavBtn('btnSlowNavOk');
      let dispatched = 0;
      const nowOk = Date.now();
      const outcome = await dispatchWrite(
        page,
        { kind: 'click', locator: page.locator('#btnSlowNavOk') },
        {
          action: 'slow navigation send',
          startTimeoutMs: 5_000,
          expectedSuccessMessage: { selector: '#lblMsg', text: '' },
          finalCheck: NO_FIELD_FINAL_CHECK,
          answerTimeoutMs: 5_000,
          deadlineAt: nowOk + 600,
          answerDeadlineAt: nowOk + 5_000,
          allowRedirect: true,
          deferMessageCheck: true,
          onDispatch: () => {
            dispatched += 1;
          },
        },
      );
      assert.equal(outcome, 'navigated');
      assert.equal(dispatched, 1);
      assert.equal(navHits, 1);

      // Case 2: same 800ms navigation with settlement at 700ms -> TIMEOUT, evidence kept.
      await page.goto(`${portal.baseUrl}/EntrySystemManager.aspx`, {
        waitUntil: 'domcontentloaded',
      });
      await addNavBtn('btnSlowNavTimeout');
      dispatched = 0;
      const nowTimeout = Date.now();
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnSlowNavTimeout') },
            {
              action: 'slow navigation timeout',
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 5_000,
              deadlineAt: nowTimeout + 600,
              answerDeadlineAt: nowTimeout + 700,
              allowRedirect: true,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('D-1: full-page submit, AutoPostBack timer, and plain confirm dismissal all keep evidence', async () => {
    const runCase = async (
      id: string,
      onclickBody: string,
      confirmText: string | undefined,
    ): Promise<number> => {
      const session = await openMockSession(browser, portal.baseUrl);
      try {
        await session.getContext().route('**/D1SubmitDone.aspx*', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: '<!DOCTYPE html><html><body><span id="lblMsg">Submitted</span></body></html>',
          });
        });
        const page = session.getPage();
        await page.evaluate(
          ({ btnId, handler }: { btnId: string; handler: string }) => {
            const btn = document.createElement('button');
            btn.id = btnId;
            btn.textContent = btnId;
            btn.setAttribute('onclick', handler);
            document.body.appendChild(btn);
          },
          { btnId: id, handler: onclickBody },
        );
        let dispatched = 0;
        await assert.rejects(() =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator(`#${id}`) },
            {
              action: id,
              startTimeoutMs: 5_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
              answerTimeoutMs: 2_000,
              confirmText,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        );
        return dispatched;
      } finally {
        await session.close();
      }
    };

    assert.equal(
      await runCase(
        'btnD1ConfirmSubmit',
        "confirm('Unexpected?'); location.href='/D1SubmitDone.aspx?from=confirm';",
        'Expected?',
      ),
      1,
    );
    assert.equal(
      await runCase(
        'btnD1InvalidSubmit',
        "window.Page_IsValid=false; window.Page_Validators=[{isvalid:false,errormessage:'Bad'}]; location.href='/D1SubmitDone.aspx?from=invalid';",
        undefined,
      ),
      1,
    );
    assert.equal(
      await runCase(
        'btnD1ConfirmTimer',
        "confirm('Unexpected?'); setTimeout(() => { window.__fireBeginRequest(document.getElementById('btnD1ConfirmTimer'), {kind:'auto'}); }, 0);",
        'Expected?',
      ),
      1,
    );
    assert.equal(await runCase('btnD1PlainDismiss', "confirm('Unexpected?');", 'Expected?'), 1);
  });

  test('R6-1 & D-4: real Chromium dropdowns use visible option.label and reject duplicate values and disabled targets', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const container = document.createElement('div');
        container.innerHTML = [
          '<select id="selExplicitLabel">',
          '  <option value="10" label="10 Area Codes">Legacy Ten</option>',
          '  <option value="255" label="255 Area Codes">Legacy 255</option>',
          '</select>',
          '<select id="selDupValue">',
          '  <option value="10">First Ten</option>',
          '  <option value="10">Second Ten</option>',
          '</select>',
          '<select id="selDisabled">',
          '  <option value="1" selected>Enabled</option>',
          '  <option value="2" disabled>Disabled Opt</option>',
          '  <optgroup label="Blocked" disabled><option value="3">Group Disabled</option></optgroup>',
          '</select>',
        ].join('');
        document.body.appendChild(container);
      });

      // Explicit label attribute is used for both read and write, submitting exact value 255.
      const read = await readSelectLabels(page, 'selExplicitLabel', 'Test');
      assert.equal(read.selected, '10 Area Codes');
      assert.deepEqual(read.options, ['10 Area Codes', '255 Area Codes']);
      await setSelectByLabel(page, 'selExplicitLabel', '255 Area Codes', 'Test');
      const after = await page.evaluate(() => {
        const el = document.getElementById('selExplicitLabel') as HTMLSelectElement;
        return {
          index: el.selectedIndex,
          value: el.value,
          label: el.options[el.selectedIndex]?.label,
        };
      });
      assert.deepEqual(after, { index: 1, value: '255', label: '255 Area Codes' });

      // Duplicate submitted value is refused before any click.
      await assert.rejects(
        () => setSelectByLabel(page, 'selDupValue', 'Second Ten', 'Test'),
        (err: unknown) =>
          err instanceof DkCloudValidationError && err.details?.reason === 'duplicate_option_value',
      );

      // Directly disabled option and optgroup-disabled option are both refused.
      for (const lbl of ['Disabled Opt', 'Group Disabled']) {
        await assert.rejects(
          () => setSelectByLabel(page, 'selDisabled', lbl, 'Test'),
          (err: unknown) =>
            err instanceof DkCloudValidationError && err.details?.reason === 'disabled_option',
        );
      }
    } finally {
      await session.close();
    }
  });

  test('item 6: parameterized matrix cells for observer combinations stay indeterminate', async () => {
    const cases: Array<{
      id:
        | 'no_begin_aborted'
        | 'our_begin_timeout'
        | 'other_begin_aborted_foreign'
        | 'other_begin_aborted_unknown'
        | 'unreadable_begin_validation'
        | 'unreadable_begin_nav';
      name: string;
      allowRedirect?: boolean;
      expected: (err: unknown) => boolean;
    }> = [
      {
        id: 'no_begin_aborted',
        name: 'no begin × aborted end',
        expected: (e) =>
          e instanceof DkCloudTransportError && e.details?.reason === 'uncorrelated_postback',
      },
      {
        id: 'our_begin_timeout',
        name: 'our begin × timeout',
        expected: (e) => e instanceof DkCloudTimeoutError,
      },
      {
        id: 'other_begin_aborted_foreign',
        name: 'other begin × aborted end (foreign webRequest)',
        expected: (e) => e instanceof DkCloudTimeoutError,
      },
      {
        id: 'other_begin_aborted_unknown',
        name: 'other begin × aborted end (unknown webRequest)',
        expected: (e) =>
          e instanceof DkCloudTransportError && e.details?.reason === 'uncorrelated_postback',
      },
      {
        id: 'unreadable_begin_validation',
        name: 'unreadable begin × client validation',
        expected: (e) =>
          e instanceof DkCloudTransportError && e.details?.reason === 'uncorrelated_postback',
      },
      {
        id: 'unreadable_begin_nav',
        name: 'unreadable begin × navigation',
        allowRedirect: true,
        expected: (e) =>
          e instanceof DkCloudTransportError && e.details?.reason === 'uncorrelated_postback',
      },
    ];

    for (const tc of cases) {
      const session = await openMockSession(browser, portal.baseUrl);
      try {
        if (tc.id === 'unreadable_begin_nav') {
          await session.getContext().route('**/SlowNavUnused.aspx', async (route) => {
            // Keep document alive briefly so evalPromise surfaces uncorrelated_postback before commit.
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 150);
            });
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html></html>' });
          });
        }
        const page = session.getPage();
        await page.evaluate(
          ({ caseId }: { caseId: string }) => {
            const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as unknown as {
              add_beginRequest(fn: (s: unknown, a: unknown) => void): void;
              remove_beginRequest(fn: unknown): void;
              __fire(err: string | null, req: object, aborted?: boolean): void;
            };
            const beginFns: Array<(s: unknown, a: unknown) => void> = [];
            const origAdd = prm.add_beginRequest.bind(prm);
            const origRem = prm.remove_beginRequest.bind(prm);
            prm.add_beginRequest = (fn) => {
              beginFns.push(fn);
              origAdd(fn);
            };
            prm.remove_beginRequest = (fn) => {
              const i = beginFns.indexOf(fn as (s: unknown, a: unknown) => void);
              if (i >= 0) beginFns.splice(i, 1);
              origRem(fn);
            };
            const other = document.createElement('input');
            other.id = 'txtMatrixOther';
            document.body.appendChild(other);
            const btn = document.createElement('button');
            btn.id = 'btnMatrix';
            btn.textContent = 'Run';
            btn.onclick = () => {
              switch (caseId) {
                case 'no_begin_aborted':
                  setTimeout(() => prm.__fire(null, { kind: 'no-begin-aborted' }, true), 5);
                  break;
                case 'our_begin_timeout':
                  window.__fireBeginRequest?.(btn, { kind: 'never-ends' });
                  break;
                case 'other_begin_aborted_foreign': {
                  const otherReq = { kind: 'foreign-abort' };
                  window.__fireBeginRequest?.(other, otherReq);
                  setTimeout(() => prm.__fire(null, otherReq, true), 5);
                  break;
                }
                case 'other_begin_aborted_unknown':
                  window.__fireBeginRequest?.(other, { kind: 'foreign' });
                  setTimeout(() => prm.__fire(null, { kind: 'unknown-abort' }, true), 5);
                  break;
                case 'unreadable_begin_validation':
                  for (const fn of beginFns.slice()) fn(prm, {});
                  window.Page_IsValid = false;
                  window.Page_Validators = [{ isvalid: false, errormessage: 'Bad' }];
                  break;
                case 'unreadable_begin_nav':
                  for (const fn of beginFns.slice()) fn(prm, {});
                  setTimeout(() => {
                    location.href = '/SlowNavUnused.aspx';
                  }, 20);
                  break;
                default:
                  break;
              }
            };
            document.body.appendChild(btn);
          },
          { caseId: tc.id },
        );
        let dispatched = 0;
        await assert.rejects(
          () =>
            dispatchWrite(
              page,
              { kind: 'click', locator: page.locator('#btnMatrix') },
              {
                action: tc.name,
                startTimeoutMs: 5_000,
                expectedSuccessMessage: { selector: '#lblMsg', text: '' },
                finalCheck: NO_FIELD_FINAL_CHECK,
                answerTimeoutMs: 200,
                allowRedirect: tc.allowRedirect,
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          tc.expected,
          tc.name,
        );
        assert.equal(dispatched, 1, tc.name);
      } finally {
        await session.close();
      }
    }
  });

  test('R4-1 & Z-3: refuses invalid paging metadata and accepts pageCount 0 only when grid is empty', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const gridStore = window as unknown as { __grids?: Record<string, unknown> };
        const makeGrid = (
          id: string,
          pageIndex: unknown,
          pageCount: unknown,
          rows: Array<Record<string, unknown>>,
        ): void => {
          gridStore.__grids = gridStore.__grids ?? {};
          gridStore.__grids[id] = {
            get_columns: () => ({
              get_length: () => 1,
              get_column: () => ({
                get_key: () => 'ID',
                get_headerText: () => 'ID',
                get_hidden: () => false,
              }),
            }),
            get_rows: () => ({
              get_length: () => rows.length,
              get_row: (r: number) => ({
                get_dataKey: () => [rows[r]?.ID ?? ''],
                get_element: () => document.createElement('tr'),
                get_cellByColumnKey: (k: string) => ({
                  get_value: () => rows[r]?.[k] ?? null,
                  set_value: () => {},
                }),
              }),
            }),
            get_behaviors: () => ({
              get_paging: () => ({
                get_pageIndex: () => pageIndex,
                get_pageCount: () => pageCount,
                get_pageSize: () => 10,
                set_pageIndex: () => {},
              }),
            }),
          };
        };

        makeGrid('grdEmptyZero', 0, 0, []);
        makeGrid('grdNonEmptyZero', 0, 0, [{ ID: '10001' }]);
        makeGrid('grdNanCount', 0, Number.NaN, [{ ID: '10001' }]);
        makeGrid('grdMissingCount', 0, undefined, [{ ID: '10001' }]);
        makeGrid('grdFloatIndex', 0.5, 2, [{ ID: '10001' }]);
        makeGrid('grdNegIndex', -1, 2, [{ ID: '10001' }]);
      });

      const emptyRows = await readWebDataGrid(page, 'grdEmptyZero', { columns: ['ID'] });
      assert.deepEqual(emptyRows, []);

      for (const gridId of [
        'grdNonEmptyZero',
        'grdNanCount',
        'grdMissingCount',
        'grdFloatIndex',
        'grdNegIndex',
      ]) {
        await assert.rejects(
          () => readWebDataGrid(page, gridId, { columns: ['ID'] }),
          (err: unknown) =>
            err instanceof DkCloudIncompleteReadError &&
            err.code === 'CLOUD_INCOMPLETE_READ' &&
            err.details?.reason === 'invalid_paging_state',
        );
      }
    } finally {
      await session.close();
    }
  });

  test('Z-4: readWebDataGrid applies timeoutMs per page when no deadlineAt is supplied', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const totalPages = 5;
        let currentPage = 0;
        const table = document.createElement('table');
        table.id = 'grdManyPages';
        document.body.appendChild(table);
        const gridStore = window as unknown as { __grids?: Record<string, unknown> };
        gridStore.__grids = gridStore.__grids ?? {};
        gridStore.__grids.grdManyPages = {
          get_columns: () => ({
            get_length: () => 1,
            get_column: () => ({
              get_key: () => 'ID',
              get_headerText: () => 'ID',
              get_hidden: () => false,
            }),
          }),
          get_rows: () => ({
            get_length: () => 1,
            get_row: () => ({
              get_dataKey: () => [`${10001 + currentPage}`],
              get_element: () => document.createElement('tr'),
              get_cellByColumnKey: () => ({
                get_value: () => `${10001 + currentPage}`,
                set_value: () => {},
              }),
            }),
          }),
          get_behaviors: () => ({
            get_paging: () => ({
              get_pageIndex: () => currentPage,
              get_pageCount: () => totalPages,
              get_pageSize: () => 1,
              set_pageIndex: (idx: number) => {
                currentPage = idx;
                window.__fireEndRequest?.(null, 80, table);
              },
            }),
          }),
        };
      });

      // 4 page moves * 80ms = ~320ms (> 200ms per-page timeout), must succeed without deadlineAt.
      const rows = await readWebDataGrid(page, 'grdManyPages', {
        columns: ['ID'],
        allPages: true,
        timeoutMs: 200,
      });
      assert.equal(rows.length, 5);
    } finally {
      await session.close();
    }
  });

  test('Y-7: dataKey selection, checkbox commit, and includeDataKey read-back', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const table = document.createElement('table');
        table.id = 'grdDataKeyTest';
        table.innerHTML =
          '<tbody data-ig="x:dk|mkr:rows">' +
          '<tr data-rowkey="10001"><td onclick="document.body.dataset.dkClicked=\'10001\'; window.__fireEndRequest(null);">Gate 1</td></tr>' +
          '<tr data-rowkey="10002"><td onclick="document.body.dataset.dkClicked=\'10002\'; window.__fireEndRequest(null);">Gate 2</td></tr>' +
          '</tbody>';
        document.body.appendChild(table);
        window.__registerGrid?.(
          'grdDataKeyTest',
          ['EntrySystemName', 'SendNow'],
          [
            { __dataKey: ['10001'], EntrySystemName: 'Gate 1', SendNow: false },
            { __dataKey: ['10002'], EntrySystemName: 'Gate 2', SendNow: false },
          ],
        );
      });
      const keyDesc = { kind: 'dataKey' as const, name: 'EntrySystemID' };
      await selectGridRowByKey(page, 'grdDataKeyTest', keyDesc, '10002');
      assert.equal(await page.evaluate(() => document.body.dataset.dkClicked), '10002');

      await setGridCheckboxCell(page, 'grdDataKeyTest', keyDesc, '10002', 'SendNow', true);
      const rows = await readWebDataGrid(page, 'grdDataKeyTest', {
        columns: ['EntrySystemName', 'SendNow'],
        includeDataKey: true,
      });
      assert.deepEqual(rows, [
        { cells: { EntrySystemName: 'Gate 1', SendNow: false }, dataKey: ['10001'] },
        { cells: { EntrySystemName: 'Gate 2', SendNow: true }, dataKey: ['10002'] },
      ]);

      await page.evaluate(() => {
        window.__registerGrid?.(
          'grdCompositeKey',
          ['EntrySystemName', 'SendNow'],
          [{ __dataKey: ['10001', 'sub'], EntrySystemName: 'Gate 1', SendNow: false }],
        );
      });
      await assert.rejects(
        () => setGridCheckboxCell(page, 'grdCompositeKey', keyDesc, '10001', 'SendNow', true),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError && err.details?.reason === 'invalid_data_key',
      );
    } finally {
      await session.close();
    }
  });

  test('Y-8: mock HolidaySchedule.aspx exposes live securityLevelWarning handler when enabled and omits it when disabled', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await withPopupPage(
        session.getContext(),
        `${portal.baseUrl}/HolidaySchedule.aspx`,
        '#chkHolidaysForSecurityLevels',
        async (popup) => {
          const onclick = await popup
            .locator('#chkHolidaysForSecurityLevels')
            .getAttribute('onclick');
          assert.match(onclick ?? '', /securityLevelWarning\(this\)/);
          const fnType = await popup.evaluate(
            () =>
              typeof (window as unknown as { securityLevelWarning?: unknown }).securityLevelWarning,
          );
          assert.equal(fnType, 'function');
        },
      );

      portal.state.holidayToggleDialog = false;
      await withPopupPage(
        session.getContext(),
        `${portal.baseUrl}/HolidaySchedule.aspx`,
        '#chkHolidaysForSecurityLevels',
        async (popup) => {
          const onclick = await popup
            .locator('#chkHolidaysForSecurityLevels')
            .getAttribute('onclick');
          assert.equal(onclick?.includes('securityLevelWarning'), false);
        },
      );
    } finally {
      portal.state.holidayToggleDialog = undefined;
      await session.close();
    }
  });

  test('Y-9: getEntrySystems accepts null optional text columns and rejects null decision columns', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        window.__registerGrid?.(
          'grdEntrySystemList',
          [
            'ID',
            'EntrySystemName',
            'ContactName',
            'ContactPhone',
            'SystemPhone',
            'MasterCode',
            'Permission',
            'Status',
            'OwnerName',
          ],
          [
            {
              ID: '10001',
              EntrySystemName: null,
              ContactName: null,
              ContactPhone: null,
              SystemPhone: '5550100',
              MasterCode: '1234',
              Permission: 'Full Access',
              Status: 'Active',
              OwnerName: null,
            },
          ],
        );
      });
      const rows = await readWebDataGrid(page, 'grdEntrySystemList', {
        columns: [
          'ID',
          'EntrySystemName',
          'ContactName',
          'ContactPhone',
          'SystemPhone',
          'MasterCode',
          'Permission',
          'Status',
          'OwnerName',
        ],
        nonNullColumns: ['ID', 'SystemPhone', 'MasterCode', 'Permission', 'Status'],
      });
      assert.equal(rows[0]?.ContactName, null);
      assert.equal(rows[0]?.OwnerName, null);

      const systems = await getEntrySystems(session);
      assert.equal(systems[0]?.id, '10001');

      await page.evaluate(() => {
        window.__registerGrid?.(
          'grdEntrySystemList',
          [
            'ID',
            'EntrySystemName',
            'ContactName',
            'ContactPhone',
            'SystemPhone',
            'MasterCode',
            'Permission',
            'Status',
            'OwnerName',
          ],
          [
            {
              ID: '10001',
              EntrySystemName: 'Synthetic Gate',
              ContactName: 'Ops',
              ContactPhone: '5550100',
              SystemPhone: null,
              MasterCode: '1234',
              Permission: 'Full Access',
              Status: 'Active',
              OwnerName: 'Owner',
            },
          ],
        );
      });
      await assert.rejects(
        () =>
          readWebDataGrid(page, 'grdEntrySystemList', {
            columns: [
              'ID',
              'EntrySystemName',
              'ContactName',
              'ContactPhone',
              'SystemPhone',
              'MasterCode',
              'Permission',
              'Status',
              'OwnerName',
            ],
            nonNullColumns: ['ID', 'SystemPhone', 'MasterCode', 'Permission', 'Status'],
          }),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError && err.details?.column === 'SystemPhone',
      );
    } finally {
      await session.close();
    }
  });

  test('R7-2: rejects disabled select, disabled fieldset, handler mutations, and pre-save drift', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const container = document.createElement('div');
        container.innerHTML = [
          '<select id="selDisabledCtrl" disabled><option value="10">10 Area Codes</option></select>',
          '<fieldset disabled><select id="selDisabledFieldset"><option value="10">10 Area Codes</option></select></fieldset>',
          '<select id="selReset"><option value="10" selected>10 Area Codes</option><option value="255">255 Area Codes</option></select>',
          '<select id="selDisablesSelf"><option value="10" selected>10 Area Codes</option><option value="255">255 Area Codes</option></select>',
          '<select id="selReplaced"><option value="10" selected>10 Area Codes</option><option value="255">255 Area Codes</option></select>',
          '<select id="selDrift"><option value="10" selected>10 Area Codes</option><option value="255">255 Area Codes</option></select>',
        ].join('');
        document.body.appendChild(container);
        document.getElementById('selReset')?.addEventListener('change', (e) => {
          (e.currentTarget as HTMLSelectElement).selectedIndex = 0;
        });
        document.getElementById('selDisablesSelf')?.addEventListener('change', (e) => {
          (e.currentTarget as HTMLSelectElement).disabled = true;
        });
        document.getElementById('selReplaced')?.addEventListener('change', (e) => {
          const oldEl = e.currentTarget as HTMLSelectElement;
          const clone = oldEl.cloneNode(true) as HTMLSelectElement;
          clone.selectedIndex = 1;
          oldEl.replaceWith(clone);
        });
      });

      await assert.rejects(
        () => setSelectByLabel(page, 'selDisabledCtrl', '10 Area Codes', 'SysInfo'),
        (e: unknown) =>
          e instanceof DkCloudValidationError && e.details?.reason === 'disabled_control',
      );
      await assert.rejects(
        () => setSelectByLabel(page, 'selDisabledFieldset', '10 Area Codes', 'SysInfo'),
        (e: unknown) =>
          e instanceof DkCloudValidationError && e.details?.reason === 'disabled_control',
      );
      await assert.rejects(
        () => setSelectByLabel(page, 'selReset', '255 Area Codes', 'SysInfo'),
        (e: unknown) =>
          e instanceof DkCloudValidationError && e.details?.reason === 'selection_changed',
      );
      await assert.rejects(
        () => setSelectByLabel(page, 'selDisablesSelf', '255 Area Codes', 'SysInfo'),
        (e: unknown) =>
          e instanceof DkCloudValidationError && e.details?.reason === 'disabled_after_change',
      );
      await assert.rejects(
        () => setSelectByLabel(page, 'selReplaced', '255 Area Codes', 'SysInfo'),
        (e: unknown) =>
          e instanceof DkCloudValidationError && e.details?.reason === 'control_replaced',
      );

      await setSelectByLabel(page, 'selDrift', '255 Area Codes', 'SysInfo');
    } finally {
      await session.close();
    }
  });

  test('R7-3: queued read expiring before arming releases FIFO and leaves page usable', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        for (const [id, delay] of [
          ['btnQ1', 220],
          ['btnQ2', 10],
          ['btnQ3', 10],
        ] as const) {
          const btn = document.createElement('button');
          btn.id = id;
          btn.textContent = id;
          btn.onclick = () => {
            window.__fireEndRequest?.(null, delay, btn);
          };
          document.body.appendChild(btn);
        }
      });

      const triggered: string[] = [];
      const p1 = waitForAsyncPostBack(
        page,
        async () => {
          triggered.push('q1');
          await page.click('#btnQ1');
        },
        { timeoutMs: 2_000, deadlineAt: Date.now() + 900 },
      );
      const p2 = waitForAsyncPostBack(
        page,
        async () => {
          triggered.push('q2');
          await page.click('#btnQ2');
        },
        { timeoutMs: 2_000, deadlineAt: Date.now() + 60 },
      );
      const p3 = waitForAsyncPostBack(
        page,
        async () => {
          triggered.push('q3');
          await page.click('#btnQ3');
        },
        { timeoutMs: 2_000, deadlineAt: Date.now() + 1_500 },
      );

      assert.equal(await p1, 'postback');
      await assert.rejects(() => p2, DkCloudTimeoutError);
      assert.equal(await p3, 'postback');
      assert.deepEqual(triggered, ['q1', 'q3']);
    } finally {
      await session.close();
    }
  });

  test('F-1: assertPostBackAccepted times out on a stalled page and marks it unusable', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.route('**/__stall_after_answer__*', () => {
        // Deliberately never fulfill to simulate a stalled navigation after answer.
      });
      await page.evaluate(() => {
        window.location.href = `${window.location.origin}/__stall_after_answer__`;
      });

      await assert.rejects(
        () => assertPostBackAccepted(page, { timeoutMs: 250, action: 'post-dispatch check' }),
        DkCloudTimeoutError,
      );
      assert.equal(isPageUnusable(page), true);
      await assert.rejects(
        () => readControls(page, { msg: { id: 'lblMsg', kind: 'text' } }, { timeoutMs: 500 }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'page_unusable',
      );
    } finally {
      await session.close();
    }
  });

  test('F-1: readControls post-dispatch popup message read times out and marks page unusable', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.route('**/__stall_popup_msg__*', () => {
        // Never fulfill.
      });
      await page.evaluate(() => {
        window.location.href = `${window.location.origin}/__stall_popup_msg__`;
      });

      await assert.rejects(
        () =>
          readControls(
            page,
            { message: { id: 'lblMsg', kind: 'text' } },
            { timeoutMs: 250, markOnPreExpiry: true },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(isPageUnusable(page), true);
    } finally {
      await session.close();
    }
  });

  for (const mode of ['0ms', '5ms', '50ms', 'raf'] as const) {
    test(`R8-1: late ${mode} handler resetting select, text input, and checkbox never submits wrong values`, async () => {
      for (const kind of ['select', 'value', 'checked'] as const) {
        const session = await openMockSession(browser, portal.baseUrl);
        try {
          const page = session.getPage();
          await page.evaluate((targetMode) => {
            const sel = document.createElement('select');
            sel.id = 'ddlLateTest';
            sel.innerHTML =
              '<option value="10" selected>10 Area Codes</option><option value="255">255 Area Codes</option>';
            const txt = document.createElement('input');
            txt.id = 'txtLateTest';
            txt.value = 'old';
            const chk = document.createElement('input');
            chk.id = 'chkLateTest';
            chk.type = 'checkbox';
            chk.checked = false;
            const save = document.createElement('button');
            save.id = 'btnLateSave';
            save.textContent = 'Save';
            save.onclick = () => {
              document.body.dataset.submitted = JSON.stringify({
                select: sel.value,
                value: txt.value,
                checked: chk.checked,
              });
              window.__fireEndRequest?.(null, 5, save);
            };
            const schedule = (fn: () => void): void => {
              if (targetMode === 'raf') {
                requestAnimationFrame(fn);
                return;
              }
              const ms = Number(targetMode.replace('ms', ''));
              setTimeout(fn, ms);
            };
            sel.onchange = () =>
              schedule(() => {
                sel.selectedIndex = 0;
              });
            txt.onchange = () =>
              schedule(() => {
                txt.value = 'old';
              });
            chk.onchange = () =>
              schedule(() => {
                chk.checked = false;
              });
            document.body.append(sel, txt, chk, save);
          }, mode);

          if (kind === 'select') {
            await setSelectByLabel(page, 'ddlLateTest', '255 Area Codes', 'LateTest');
          } else if (kind === 'value') {
            await setInputValue(page, 'txtLateTest', 'new');
          } else {
            await setCheckboxValue(page, 'chkLateTest', true);
          }

          let dispatched = 0;
          const expectedField =
            kind === 'select'
              ? ({ kind: 'select', id: 'ddlLateTest', label: '255 Area Codes' } as const)
              : kind === 'value'
                ? ({ kind: 'value', id: 'txtLateTest', value: 'new' } as const)
                : ({ kind: 'checked', id: 'chkLateTest', checked: true } as const);

          try {
            await dispatchWrite(
              page,
              { kind: 'click', locator: page.locator('#btnLateSave') },
              {
                action: 'late save check',
                startTimeoutMs: 2_000,
                answerTimeoutMs: 2_000,
                expectedSuccessMessage: { selector: '#lblMsg', text: '' },
                onDispatch: () => {
                  dispatched += 1;
                },
                finalCheck: { kind: 'form', screen: 'LateTest', fields: [expectedField] },
              },
            );
            // If 50ms timer had not fired yet when atomic check+click ran, the submitted value MUST be the intended value.
            const submitted = JSON.parse(
              await page.evaluate(() => document.body.dataset.submitted ?? '{}'),
            ) as { select: string; value: string; checked: boolean };
            if (kind === 'select') {
              assert.equal(submitted.select, '255');
            } else if (kind === 'value') {
              assert.equal(submitted.value, 'new');
            } else {
              assert.equal(submitted.checked, true);
            }
          } catch (err) {
            assert.ok(err instanceof DkCloudValidationError);
            const submitted = await page.evaluate(() => document.body.dataset.submitted ?? '');
            assert.equal(submitted, '', `save must never submit reset ${kind} (${mode})`);
            if (mode !== '50ms') {
              assert.equal(dispatched, 0, `expected zero onDispatch for ${kind} (${mode})`);
            }
          }
        } finally {
          await session.close();
        }
      }
    });
  }

  test('R8-2: queued setGridCheckboxCell refuses disappeared row before onDispatch with zero commits', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const blocker = document.createElement('button');
        blocker.id = 'btnGridBlocker';
        blocker.onclick = () => {
          window.__fireEndRequest?.(null, 220, blocker);
        };
        const gridEl = document.createElement('div');
        gridEl.id = 'grdQueueRace';
        document.body.append(blocker, gridEl);

        let commits = 0;
        let rows = [{ id: '10001', enabled: false }];
        const grid = {
          get_columns: () => ({
            get_length: () => 2,
            get_column: (i: number) => ({
              get_key: () => (i === 0 ? 'EntrySystemID' : 'Enabled'),
              get_headerText: () => '',
              get_hidden: () => false,
            }),
          }),
          get_rows: () => ({
            get_length: () => rows.length,
            get_row: (r: number) => ({
              get_dataKey: () => [rows[r]?.id],
              get_element: () => document.body,
              get_cellByColumnKey: (key: string) =>
                key === 'EntrySystemID'
                  ? { get_value: () => rows[r]?.id, set_value: () => {} }
                  : {
                      get_value: () => rows[r]?.enabled,
                      set_value: (v: unknown) => {
                        if (rows[r]) {
                          rows[r].enabled = Boolean(v);
                        }
                      },
                    },
            }),
          }),
          get_behaviors: () => ({
            get_paging: () => null,
            get_editingCore: () => ({
              commit: () => {
                commits += 1;
              },
            }),
          }),
        };
        const origFind = window.$find;
        window.$find = (id: string) => (id === 'grdQueueRace' ? grid : (origFind?.(id) ?? null));
        (
          window as unknown as { __dropQueuedRow: () => void; __getQueuedCommits: () => number }
        ).__dropQueuedRow = () => {
          rows = [];
        };
        (window as unknown as { __getQueuedCommits: () => number }).__getQueuedCommits = () =>
          commits;
      });

      const first = waitForAsyncPostBack(page, () => page.click('#btnGridBlocker'), {
        timeoutMs: 2_000,
      });
      let dispatched = 0;
      const queued = setGridCheckboxCell(
        page,
        'grdQueueRace',
        { kind: 'column', name: 'EntrySystemID' },
        '10001',
        'Enabled',
        true,
        {
          commit: true,
          timeoutMs: 2_000,
          onDispatch: () => {
            dispatched += 1;
          },
        },
      );
      setTimeout(() => {
        void page.evaluate(() => {
          (window as unknown as { __dropQueuedRow: () => void }).__dropQueuedRow();
        });
      }, 60);

      assert.equal(await first, 'postback');
      await assert.rejects(
        () => queued,
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError && err.details?.reason === 'missing_row',
      );
      assert.equal(dispatched, 0);
      assert.equal(
        await page.evaluate(() =>
          (window as unknown as { __getQueuedCommits: () => number }).__getQueuedCommits(),
        ),
        0,
      );
    } finally {
      await session.close();
    }
  });

  test('R9-3: browser callback enforces startDeadlineAt immediately before click after slow field verification', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const a = document.createElement('input');
        a.id = 'txtR93A';
        a.value = 'ok';
        const b = document.createElement('input');
        b.id = 'txtR93B';
        b.value = 'ok';
        let reads = 0;
        let bValue = 'ok';
        Object.defineProperty(b, 'value', {
          configurable: true,
          get(): string {
            reads += 1;
            if (reads === 2) {
              // Bounded busy-wait inside the atomic check+click turn pushes past startDeadlineAt.
              const until = Date.now() + 350;
              while (Date.now() < until) {
                // Intentionally hold the JS turn past the 250ms start deadline.
              }
            }
            return bValue;
          },
          set(v: string) {
            bValue = v;
          },
        });
        const save = document.createElement('button');
        save.id = 'btnR93Save';
        save.textContent = 'Save';
        save.onclick = () => {
          document.body.dataset.r93Saved = 'true';
          window.__fireEndRequest?.(null, 5, save);
        };
        document.body.append(a, b, save);
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnR93Save') },
            {
              action: 'r9-3 late save',
              startTimeoutMs: 250,
              answerTimeoutMs: 2_000,
              deadlineAt: Date.now() + 250,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              onDispatch: () => {
                dispatched += 1;
              },
              finalCheck: {
                kind: 'form',
                screen: 'R93',
                fields: [
                  { kind: 'value', id: 'txtR93A', value: 'ok' },
                  { kind: 'value', id: 'txtR93B', value: 'ok' },
                ],
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);

      // Runs on the browser thread after the busy-wait turn finishes, confirming click never fired.
      const saved = await page.evaluate(() => document.body.dataset.r93Saved ?? '');
      assert.equal(saved, '');
    } finally {
      await session.close();
    }
  });

  test('DD-1: answer clock starts at dispatch admission so slow prep does not eat answer budget', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnDd1Prep';
        save.textContent = 'Save';
        save.onclick = () => {
          document.body.dataset.dd1Saved = 'true';
          // Scaled down 12s answer on a 60s step / 30s session (200ms prep + 120ms answer = 320ms > 300ms session timeout).
          window.__fireEndRequest?.(null, 120, save);
        };
        document.body.append(save);
      });

      const realLocator = page.locator('#btnDd1Prep');
      const slowTrialLocator = new Proxy(realLocator, {
        get(target, prop, receiver) {
          if (prop === 'click') {
            return async (opts?: { trial?: boolean; timeout?: number }) => {
              if (opts?.trial === true) {
                await new Promise<void>((resolve) => setTimeout(resolve, 200));
              }
              return target.click(opts);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      const outcome = await dispatchWrite(
        page,
        { kind: 'click', locator: slowTrialLocator },
        {
          action: 'dd-1 slow prep save',
          startTimeoutMs: 600,
          answerTimeoutMs: 300,
          answerReserveMs: 150,
          deadlineAt: Date.now() + 600,
          onDispatch: () => {
            dispatched += 1;
          },
          expectedSuccessMessage: { selector: '#lblMsg', text: '' },
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );
      assert.equal(outcome, 'postback');
      assert.equal(dispatched, 1);
      assert.equal(await page.evaluate(() => document.body.dataset.dd1Saved ?? ''), 'true');
    } finally {
      await session.close();
    }
  });

  test('DD-1: abort during trial click prevents onDispatch and click', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnDd1Abort';
        save.textContent = 'Save';
        save.onclick = () => {
          document.body.dataset.dd1AbortedClicked = 'true';
          window.__fireEndRequest?.(null, 5, save);
        };
        document.body.append(save);
      });

      const controller = new AbortController();
      const realLocator = page.locator('#btnDd1Abort');
      const abortingTrialLocator = new Proxy(realLocator, {
        get(target, prop, receiver) {
          if (prop === 'click') {
            return async (opts?: { trial?: boolean; timeout?: number }) => {
              if (opts?.trial === true) {
                await target.click(opts);
                controller.abort(new Error('stopped during trial click'));
                return;
              }
              return target.click(opts);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: abortingTrialLocator },
            {
              action: 'dd-1 abort trial',
              startTimeoutMs: 2_000,
              answerTimeoutMs: 2_000,
              deadlineAt: Date.now() + 2_000,
              signal: controller.signal,
              onDispatch: () => {
                dispatched += 1;
              },
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        /stopped during trial click/,
      );
      assert.equal(dispatched, 0);
      assert.equal(await page.evaluate(() => document.body.dataset.dd1AbortedClicked ?? ''), '');
    } finally {
      await session.close();
    }
  });

  test('EE-1: trigger evaluate returning after click-start cutoff still succeeds under answer deadline', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnEe1LateIpc';
        save.textContent = 'Save';
        save.onclick = () => {
          document.body.dataset.ee1LateIpc = 'true';
          window.__fireEndRequest?.(null, 20, save);
        };
        document.body.append(save);
      });

      const realEvaluate = realPage.evaluate.bind(realPage);
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'evaluate') {
            return async (fn: unknown, arg?: unknown) => {
              const res: unknown = await Reflect.apply(realEvaluate, target, [fn, arg]);
              if (
                typeof arg === 'object' &&
                arg !== null &&
                'timerSlotId' in arg &&
                arg.timerSlotId !== undefined
              ) {
                // Click and answer happened quickly; delay IPC return past the 200ms start cutoff but inside 500ms answer deadline.
                await new Promise<void>((resolve) => setTimeout(resolve, 260));
              }
              return res;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      const outcome = await dispatchWrite(
        patchedPage,
        { kind: 'click', locator: realPage.locator('#btnEe1LateIpc') },
        {
          action: 'ee-1 delayed trigger ipc',
          startTimeoutMs: 500,
          answerTimeoutMs: 500,
          answerReserveMs: 300,
          deadlineAt: Date.now() + 500,
          onDispatch: () => {
            dispatched += 1;
          },
          expectedSuccessMessage: { selector: '#lblMsg', text: '' },
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );
      assert.equal(outcome, 'postback');
      assert.equal(dispatched, 1);
      assert.equal(await realPage.evaluate(() => document.body.dataset.ee1LateIpc ?? ''), 'true');
    } finally {
      await session.close();
    }
  });

  test('EE-1: page stalled past answer deadline refuses to click inside the browser turn', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const input = document.createElement('input');
        input.id = 'txtEe1Stall';
        input.value = 'ok';
        let reads = 0;
        let current = 'ok';
        Object.defineProperty(input, 'value', {
          configurable: true,
          get(): string {
            reads += 1;
            if (reads === 2) {
              const until = Date.now() + 350;
              while (Date.now() < until) {
                // Stall the browser turn past the admitted answer deadline.
              }
            }
            return current;
          },
          set(v: string) {
            current = v;
          },
        });
        const save = document.createElement('button');
        save.id = 'btnEe1StallSave';
        save.onclick = () => {
          document.body.dataset.ee1StallClicked = 'true';
          window.__fireEndRequest?.(null, 5, save);
        };
        document.body.append(input, save);
      });

      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnEe1StallSave') },
            {
              action: 'ee-1 stalled page',
              startTimeoutMs: 250,
              answerTimeoutMs: 250,
              deadlineAt: Date.now() + 250,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: {
                kind: 'form',
                screen: 'EE1Stall',
                fields: [{ kind: 'value', id: 'txtEe1Stall', value: 'ok' }],
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(await page.evaluate(() => document.body.dataset.ee1StallClicked ?? ''), '');
    } finally {
      await session.close();
    }
  });

  test('EE-1: beginRequest without endRequest times out and leaves no listener or slot on the page', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const win = window as unknown as {
          __ee1BeginCount?: number;
          __ee1EndCount?: number;
        };
        const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance() as
          | {
              add_beginRequest?: (fn: unknown) => void;
              remove_beginRequest?: (fn: unknown) => void;
              add_endRequest: (fn: unknown) => void;
              remove_endRequest: (fn: unknown) => void;
            }
          | undefined;
        if (prm) {
          win.__ee1BeginCount = 0;
          win.__ee1EndCount = 0;
          const origAddB = prm.add_beginRequest?.bind(prm);
          const origRemB = prm.remove_beginRequest?.bind(prm);
          const origAddE = prm.add_endRequest.bind(prm);
          const origRemE = prm.remove_endRequest.bind(prm);
          prm.add_beginRequest = (fn: unknown) => {
            win.__ee1BeginCount = (win.__ee1BeginCount ?? 0) + 1;
            origAddB?.(fn);
          };
          prm.remove_beginRequest = (fn: unknown) => {
            win.__ee1BeginCount = Math.max(0, (win.__ee1BeginCount ?? 0) - 1);
            origRemB?.(fn);
          };
          prm.add_endRequest = (fn: unknown) => {
            win.__ee1EndCount = (win.__ee1EndCount ?? 0) + 1;
            origAddE(fn);
          };
          prm.remove_endRequest = (fn: unknown) => {
            win.__ee1EndCount = Math.max(0, (win.__ee1EndCount ?? 0) - 1);
            origRemE(fn);
          };
        }
        const save = document.createElement('button');
        save.id = 'btnEe1Orphan';
        save.onclick = () => {
          window.__fireBeginRequest?.(save, { kind: 'orphan' });
        };
        document.body.append(save);
      });

      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnEe1Orphan') },
            {
              action: 'ee-1 orphan beginRequest',
              startTimeoutMs: 250,
              answerTimeoutMs: 250,
              deadlineAt: Date.now() + 250,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        DkCloudTimeoutError,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      const state = await page.evaluate(() => {
        const win = window as unknown as {
          __ee1BeginCount?: number;
          __ee1EndCount?: number;
          __dkPostBackQueue?: Record<string, unknown>;
          __dkPostBackCancels?: Record<string, unknown>;
          __dkPostBackSettled?: Record<string, unknown>;
          __dkPostBackStartTimers?: Record<string, unknown>;
        };
        return {
          beginListeners: win.__ee1BeginCount ?? -1,
          endListeners: win.__ee1EndCount ?? -1,
          queueKeys: Object.keys(win.__dkPostBackQueue ?? {}),
          cancelKeys: Object.keys(win.__dkPostBackCancels ?? {}),
          settledKeys: Object.keys(win.__dkPostBackSettled ?? {}),
          timerKeys: Object.keys(win.__dkPostBackStartTimers ?? {}),
        };
      });
      assert.deepEqual(state, {
        beginListeners: 0,
        endListeners: 0,
        queueKeys: [],
        cancelKeys: [],
        settledKeys: [],
        timerKeys: [],
      });
    } finally {
      await session.close();
    }
  });

  test('EE-1 (R3-3): exact reserve boundary refuses before onDispatch with zero clicks', async (t) => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnEe1Boundary';
        save.onclick = () => {
          document.body.dataset.ee1BoundaryClicked = 'true';
        };
        document.body.append(save);
      });
      t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnEe1Boundary') },
            {
              action: 'ee-1 exact reserve boundary',
              startTimeoutMs: 30_000,
              answerTimeoutMs: 30_000,
              answerReserveMs: 15_000,
              deadlineAt: 1_000_000 + 15_000,
              onDispatch: () => {
                dispatched += 1;
              },
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        (err: unknown) =>
          err instanceof DkCloudTimeoutError && err.details?.reason === 'answer_reserve_exceeded',
      );
      assert.equal(dispatched, 0);
      assert.equal(await page.evaluate(() => document.body.dataset.ee1BoundaryClicked ?? ''), '');
    } finally {
      await session.close();
    }
  });

  test('EE-2: unexpected alert during trial click prevents onDispatch and click', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnEe2Alert';
        save.onclick = () => {
          document.body.dataset.ee2AlertClicked = 'true';
          window.__fireEndRequest?.(null, 5, save);
        };
        document.body.append(save);
      });

      const realLocator = page.locator('#btnEe2Alert');
      const alertingTrialLocator = new Proxy(realLocator, {
        get(target, prop, receiver) {
          if (prop === 'click') {
            return async (opts?: { trial?: boolean; timeout?: number }) => {
              if (opts?.trial === true) {
                await target.click(opts);
                await page.evaluate(() => {
                  alert('Unexpected alert during trial');
                });
                return;
              }
              return target.click(opts);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: alertingTrialLocator },
            {
              action: 'ee-2 alert during trial',
              startTimeoutMs: 2_000,
              answerTimeoutMs: 2_000,
              deadlineAt: Date.now() + 2_000,
              onDispatch: () => {
                dispatched += 1;
              },
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        DkCloudValidationError,
      );
      assert.equal(dispatched, 0);
      assert.equal(await page.evaluate(() => document.body.dataset.ee2AlertClicked ?? ''), '');
    } finally {
      await session.close();
    }
  });

  test('FF-4: hung dialog.accept() times out at deadline and retires the page', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnFf4Hang';
        btn.onclick = () => {
          confirm('Delete item?');
          window.__fireEndRequest?.(null, 5, btn);
        };
        document.body.append(btn);
      });

      const realOn = realPage.on.bind(realPage);
      const realOff = realPage.off.bind(realPage);
      const dialogListeners: Array<(d: unknown) => void> = [];
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'on') {
            return (event: string, listener: (d: unknown) => void): unknown => {
              if (event === 'dialog') {
                dialogListeners.push(listener);
                return target;
              }
              return Reflect.apply(realOn, target, [event, listener]) as unknown;
            };
          }
          if (prop === 'off') {
            return (event: string, listener: (d: unknown) => void): unknown => {
              if (event === 'dialog') {
                const idx = dialogListeners.indexOf(listener);
                if (idx >= 0) {
                  dialogListeners.splice(idx, 1);
                }
                return target;
              }
              return Reflect.apply(realOff, target, [event, listener]) as unknown;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      const fakeDialog = {
        type: () => 'confirm',
        message: () => 'Delete item?',
        accept: () => new Promise<void>(() => {}),
        dismiss: () => Promise.resolve(),
      };
      const realLocator = realPage.locator('#btnFf4Hang');
      const triggeringLocator = new Proxy(realLocator, {
        get(target, prop, receiver) {
          if (prop === 'click') {
            return async (opts?: { trial?: boolean; timeout?: number }) => {
              if (opts?.trial === true) {
                await target.click(opts);
                for (const fn of [...dialogListeners]) {
                  fn(fakeDialog);
                }
                return;
              }
              return target.click(opts);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      const startedAt = Date.now();
      await assert.rejects(
        () =>
          dispatchWrite(
            patchedPage,
            { kind: 'click', locator: triggeringLocator },
            {
              action: 'ff-4 hung dialog accept',
              startTimeoutMs: 250,
              answerTimeoutMs: 250,
              deadlineAt: startedAt + 250,
              confirmText: 'Delete item?',
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(isPageUnusable(patchedPage), true);
      assert.ok(Date.now() - startedAt < 2_500);
    } finally {
      await session.close();
    }
  });

  test('FF-4: dialog.accept() rejecting while click is pending produces no unhandledRejection', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnFf4Rej';
        btn.onclick = () => {
          window.__fireEndRequest?.(null, 80, btn);
        };
        document.body.append(btn);
      });

      const realOn = realPage.on.bind(realPage);
      const realOff = realPage.off.bind(realPage);
      const dialogListeners: Array<(d: unknown) => void> = [];
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'on') {
            return (event: string, listener: (d: unknown) => void): unknown => {
              if (event === 'dialog') {
                dialogListeners.push(listener);
                return target;
              }
              return Reflect.apply(realOn, target, [event, listener]) as unknown;
            };
          }
          if (prop === 'off') {
            return (event: string, listener: (d: unknown) => void): unknown => {
              if (event === 'dialog') {
                const idx = dialogListeners.indexOf(listener);
                if (idx >= 0) {
                  dialogListeners.splice(idx, 1);
                }
                return target;
              }
              return Reflect.apply(realOff, target, [event, listener]) as unknown;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      const fakeDialog = {
        type: () => 'confirm',
        message: () => 'Delete item?',
        accept: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          throw new Error('accept failed while pending');
        },
        dismiss: () => Promise.resolve(),
      };
      const realLocator = realPage.locator('#btnFf4Rej');
      const triggeringLocator = new Proxy(realLocator, {
        get(target, prop, receiver) {
          if (prop === 'click') {
            return async (opts?: { trial?: boolean; timeout?: number }) => {
              if (opts?.trial === true) {
                await target.click(opts);
                for (const fn of [...dialogListeners]) {
                  fn(fakeDialog);
                }
                return;
              }
              return target.click(opts);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      await assert.rejects(
        () =>
          dispatchWrite(
            patchedPage,
            { kind: 'click', locator: triggeringLocator },
            {
              action: 'ff-4 rejected dialog accept',
              startTimeoutMs: 2_000,
              answerTimeoutMs: 2_000,
              deadlineAt: Date.now() + 2_000,
              confirmText: 'Delete item?',
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        /accept failed while pending/,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await session.close();
    }
  });

  test('FF-5: redirect during the click call recovers as navigated (submitted, not unknown)', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const realPage = session.getPage();
      await realPage.goto(`${portal.baseUrl}/SendData.aspx`, { waitUntil: 'domcontentloaded' });
      const realEvaluate = realPage.evaluate.bind(realPage);
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'evaluate') {
            return async (fn: unknown, arg?: unknown) => {
              if (
                typeof arg === 'object' &&
                arg !== null &&
                'timerSlotId' in arg &&
                arg.timerSlotId !== undefined
              ) {
                // Simulate same-origin navigation destroying the JS execution context during the click call.
                await realPage.goto(`${portal.baseUrl}/SessionLog.aspx`, {
                  waitUntil: 'domcontentloaded',
                });
                throw new Error(
                  'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
                );
              }
              return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      const outcome = await dispatchWrite(
        patchedPage,
        { kind: 'click', locator: realPage.locator('#btnOK') },
        {
          action: 'ff-5 sendData click redirect',
          startTimeoutMs: 5_000,
          answerTimeoutMs: 5_000,
          deadlineAt: Date.now() + 5_000,
          allowRedirect: true,
          onDispatch: () => {
            dispatched += 1;
          },
          expectedSuccessMessage: { selector: '#lblMsg', text: '' },
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );
      assert.equal(outcome, 'navigated');
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('GG-1: trigger evaluate delayed past startDeadlineAt inside answerDeadlineAt refuses to click and keeps dispatch evidence', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const save = document.createElement('button');
        save.id = 'btnGg1LateStart';
        save.textContent = 'Save';
        save.onclick = () => {
          document.body.dataset.gg1Clicked = 'true';
          window.__fireEndRequest?.(null, 10, save);
        };
        document.body.append(save);
      });

      const realEvaluate = realPage.evaluate.bind(realPage);
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'evaluate') {
            return async (fn: unknown, arg?: unknown) => {
              if (
                typeof arg === 'object' &&
                arg !== null &&
                'timerSlotId' in arg &&
                arg.timerSlotId !== undefined
              ) {
                // Delay BEFORE executing the browser mutation past startDeadlineAt (+200ms) while staying inside answerDeadlineAt (+600ms).
                await new Promise<void>((resolve) => setTimeout(resolve, 260));
              }
              return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          dispatchWrite(
            patchedPage,
            { kind: 'click', locator: realPage.locator('#btnGg1LateStart') },
            {
              action: 'gg-1 delayed before click',
              startTimeoutMs: 600,
              answerTimeoutMs: 600,
              answerReserveMs: 400,
              deadlineAt: Date.now() + 600,
              onDispatch: () => {
                dispatched += 1;
              },
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);
      assert.equal(await realPage.evaluate(() => document.body.dataset.gg1Clicked ?? ''), '');
    } finally {
      await session.close();
    }
  });

  test('HH-7: setGridCheckboxCell with commit: false enforces deadlineAt in browser before mutating cell', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const gridEl = document.createElement('div');
        gridEl.id = 'grdHh7';
        document.body.append(gridEl);

        const row = { id: '10001', enabled: false };
        let setValueCalls = 0;
        const grid = {
          get_columns: () => ({
            get_length: () => 2,
            get_column: (i: number) => ({
              get_key: () => (i === 0 ? 'EntrySystemID' : 'Enabled'),
              get_headerText: () => '',
              get_hidden: () => false,
            }),
          }),
          get_rows: () => ({
            get_length: () => 1,
            get_row: () => ({
              get_dataKey: () => [row.id],
              get_element: () => document.body,
              get_cellByColumnKey: (key: string) =>
                key === 'EntrySystemID'
                  ? { get_value: () => row.id, set_value: () => {} }
                  : {
                      get_value: () => row.enabled,
                      set_value: (v: unknown) => {
                        setValueCalls += 1;
                        row.enabled = Boolean(v);
                      },
                    },
            }),
          }),
          get_behaviors: () => ({
            get_paging: () => null,
            get_editingCore: () => null,
          }),
        };
        const origFind = window.$find;
        window.$find = (id: string) => (id === 'grdHh7' ? grid : (origFind?.(id) ?? null));
        (
          window as unknown as {
            __hh7State: () => { setValueCalls: number; enabled: boolean };
          }
        ).__hh7State = () => ({ setValueCalls, enabled: row.enabled });
      });

      const realEvaluate = realPage.evaluate.bind(realPage);
      let delayedSet = false;
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'evaluate') {
            return async (fn: unknown, arg?: unknown) => {
              const isGridCellSet =
                typeof arg === 'object' &&
                arg !== null &&
                'action' in arg &&
                typeof arg.action === 'object' &&
                arg.action !== null &&
                'kind' in arg.action &&
                arg.action.kind === 'gridCellSet';
              if (isGridCellSet) {
                delayedSet = true;
                await new Promise<void>((resolve) => setTimeout(resolve, 260));
              }
              return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });

      await assert.rejects(
        () =>
          setGridCheckboxCell(
            patchedPage,
            'grdHh7',
            { kind: 'column', name: 'EntrySystemID' },
            '10001',
            'Enabled',
            true,
            { commit: false, timeoutMs: 2_000, deadlineAt: Date.now() + 180 },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(delayedSet, true);
      const state = await realPage.evaluate(() =>
        (
          window as unknown as {
            __hh7State: () => { setValueCalls: number; enabled: boolean };
          }
        ).__hh7State(),
      );
      assert.deepEqual(state, { setValueCalls: 0, enabled: false });
    } finally {
      await session.close();
    }
  });

  test('II-2: form setters delayed past deadlineAt leave controls unchanged and emit no events', async () => {
    for (const kind of ['input', 'checkbox', 'select'] as const) {
      const session = await openMockSession(browser, portal.baseUrl);
      try {
        const realPage = session.getPage();
        await realPage.evaluate(() => {
          const wrap = document.createElement('div');
          const input = document.createElement('input');
          input.id = 'ii2Input';
          input.value = 'orig';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.id = 'ii2Check';
          chk.checked = false;
          const sel = document.createElement('select');
          sel.id = 'ii2Select';
          const optA = document.createElement('option');
          optA.value = 'a';
          optA.text = 'Alpha';
          const optB = document.createElement('option');
          optB.value = 'b';
          optB.text = 'Beta';
          sel.append(optA, optB);
          sel.selectedIndex = 0;
          let events = 0;
          for (const el of [input, chk, sel]) {
            el.addEventListener('input', () => {
              events += 1;
            });
            el.addEventListener('change', () => {
              events += 1;
            });
          }
          wrap.append(input, chk, sel);
          document.body.append(wrap);
          (
            window as unknown as {
              __ii2State: () => {
                input: string;
                checked: boolean;
                selectedIndex: number;
                events: number;
              };
            }
          ).__ii2State = () => ({
            input: input.value,
            checked: chk.checked,
            selectedIndex: sel.selectedIndex,
            events,
          });
        });

        const realEvaluate = realPage.evaluate.bind(realPage);
        let delayNext = true;
        const patchedPage = new Proxy(realPage, {
          get(target, prop, receiver) {
            if (prop === 'evaluate') {
              return async (fn: unknown, arg?: unknown) => {
                if (delayNext) {
                  delayNext = false;
                  await new Promise<void>((resolve) => setTimeout(resolve, 260));
                }
                return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === 'function') {
              return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
            }
            return value;
          },
        });

        const budget = {
          deadlineAt: Date.now() + 180,
          timeoutMs: 2_000,
          action: `setting ii2 ${kind}`,
        };
        await assert.rejects(
          () =>
            kind === 'input'
              ? setInputValue(patchedPage, 'ii2Input', 'changed', budget)
              : kind === 'checkbox'
                ? setCheckboxValue(patchedPage, 'ii2Check', true, budget)
                : setSelectByLabel(patchedPage, 'ii2Select', 'Beta', 'II2Screen', budget),
          DkCloudTimeoutError,
          kind,
        );

        const state = await realPage.evaluate(() =>
          (
            window as unknown as {
              __ii2State: () => {
                input: string;
                checked: boolean;
                selectedIndex: number;
                events: number;
              };
            }
          ).__ii2State(),
        );
        assert.deepEqual(
          state,
          { input: 'orig', checked: false, selectedIndex: 0, events: 0 },
          kind,
        );
      } finally {
        await session.close();
      }
    }
  });

  test('JJ-2: writeFormControl enforces deadlineAt in browser for relayPair, holidayDate, clearInputs, and clearUpdateWarning', async () => {
    for (const kind of [
      'relayPair',
      'holidayDate',
      'holidayDateBetween',
      'clearInputs',
      'clearUpdateWarning',
    ] as const) {
      const session = await openMockSession(browser, portal.baseUrl);
      try {
        const realPage = session.getPage();
        await realPage.evaluate(() => {
          const wrap = document.createElement('div');
          const active = document.createElement('input');
          active.type = 'checkbox';
          active.id = 'chkActive_01_1';
          active.checked = false;
          const inactive = document.createElement('input');
          inactive.type = 'checkbox';
          inactive.id = 'chkInactive_01_1';
          inactive.checked = true;
          const month = document.createElement('select');
          month.id = 'ddlMonth_1';
          for (const v of ['', '01', '12']) {
            const opt = document.createElement('option');
            opt.value = v;
            opt.text = v;
            month.append(opt);
          }
          month.value = '01';
          const day = document.createElement('select');
          day.id = 'ddlDay_1';
          for (const v of ['', '01', '25']) {
            const opt = document.createElement('option');
            opt.value = v;
            opt.text = v;
            day.append(opt);
          }
          day.value = '01';
          const search = document.createElement('input');
          search.id = 'txtSearchA';
          search.value = 'keep';
          const warn = document.createElement('input');
          warn.id = 'hdnUpdateWarning';
          warn.value = 'y';

          let events = 0;
          let dayEvents = 0;
          for (const el of [active, inactive, month, search]) {
            el.addEventListener('input', () => {
              events += 1;
            });
            el.addEventListener('change', () => {
              events += 1;
            });
          }
          day.addEventListener('change', () => {
            dayEvents += 1;
          });
          wrap.append(active, inactive, month, day, search, warn);
          document.body.append(wrap);
          (
            window as unknown as {
              __jj2State: () => {
                active: boolean;
                inactive: boolean;
                month: string;
                day: string;
                search: string;
                warn: string;
                events: number;
                dayEvents: number;
              };
            }
          ).__jj2State = () => ({
            active: active.checked,
            inactive: inactive.checked,
            month: month.value,
            day: day.value,
            search: search.value,
            warn: warn.value,
            events,
            dayEvents,
          });
        });

        const realEvaluate = realPage.evaluate.bind(realPage);
        if (kind === 'holidayDateBetween') {
          await realPage.evaluate(() => {
            const origNow = Date.now.bind(Date);
            window.processMonth = () => {
              Date.now = () => origNow() + 60_000;
            };
          });
          await assert.rejects(
            () =>
              writeFormControl(
                realPage,
                { kind: 'holidayDate', seq: 1, month: '12', day: '25' },
                { deadlineAt: Date.now() + 5_000, timeoutMs: 5_000, action: 'jj2 holiday between' },
                'HolidaySchedule.aspx',
              ),
            DkCloudTimeoutError,
            kind,
          );
          const state = await realPage.evaluate(() =>
            (
              window as unknown as {
                __jj2State: () => {
                  month: string;
                  day: string;
                  events: number;
                  dayEvents: number;
                };
              }
            ).__jj2State(),
          );
          assert.deepEqual(
            {
              month: state.month,
              day: state.day,
              events: state.events,
              dayEvents: state.dayEvents,
            },
            { month: '12', day: '01', events: 1, dayEvents: 0 },
            kind,
          );
          continue;
        }

        let delayNext = true;
        const patchedPage = new Proxy(realPage, {
          get(target, prop, receiver) {
            if (prop === 'evaluate') {
              return async (fn: unknown, arg?: unknown) => {
                if (delayNext) {
                  delayNext = false;
                  await new Promise<void>((resolve) => setTimeout(resolve, 260));
                }
                return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === 'function') {
              return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
            }
            return value;
          },
        });

        const budget = {
          deadlineAt: Date.now() + 180,
          timeoutMs: 2_000,
          action: `jj2 ${kind}`,
        };
        await assert.rejects(
          () =>
            kind === 'relayPair'
              ? writeFormControl(
                  patchedPage,
                  { kind: 'relayPair', relayCode: '01', active: true },
                  budget,
                )
              : kind === 'holidayDate'
                ? writeFormControl(
                    patchedPage,
                    { kind: 'holidayDate', seq: 1, month: '12', day: '25' },
                    budget,
                  )
                : kind === 'clearInputs'
                  ? writeFormControl(
                      patchedPage,
                      { kind: 'clearInputs', ids: ['txtSearchA'] },
                      budget,
                    )
                  : clearUpdateWarning(patchedPage, budget),
          DkCloudTimeoutError,
          kind,
        );
        const state = await realPage.evaluate(() =>
          (
            window as unknown as {
              __jj2State: () => {
                active: boolean;
                inactive: boolean;
                month: string;
                day: string;
                search: string;
                warn: string;
                events: number;
                dayEvents: number;
              };
            }
          ).__jj2State(),
        );
        assert.deepEqual(
          state,
          {
            active: false,
            inactive: true,
            month: '01',
            day: '01',
            search: 'keep',
            warn: 'y',
            events: 0,
            dayEvents: 0,
          },
          kind,
        );
      } finally {
        await session.close();
      }
    }
  });

  test('MM-2: page-reported timeout error marks page unusable after trigger starts', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await assert.rejects(
        () =>
          waitForAsyncPostBack(
            page,
            async () => {
              await page.evaluate(() => {
                (
                  window as unknown as {
                    __fireEndRequest: (err: string, delayMs?: number) => void;
                  }
                ).__fireEndRequest('Async postback timed out on server.', 5);
              });
            },
            { timeoutMs: 2_000 },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(isPageUnusable(page), true);
    } finally {
      await session.close();
    }
  });

  test('dispatchWrite blurs a focused form field and aborts Save if blur alters its value', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.setContent(`
        <input id="txtName" type="text" value="Alice" />
        <button id="btnSave" type="button">Save</button>
      `);
      await page.evaluate(() => {
        const win = window as unknown as { __blurred?: boolean; __saved?: boolean };
        win.__blurred = false;
        win.__saved = false;
        const input = document.getElementById('txtName') as HTMLInputElement;
        const btn = document.getElementById('btnSave') as HTMLButtonElement;
        input.addEventListener('blur', () => {
          win.__blurred = true;
          input.value = 'Truncated';
        });
        btn.addEventListener('click', () => {
          win.__saved = true;
        });
        input.focus();
      });

      let dispatched = false;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnSave') },
            {
              action: 'saving test form',
              startTimeoutMs: 2_000,
              answerTimeoutMs: 2_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              onDispatch: () => {
                dispatched = true;
              },
              finalCheck: {
                kind: 'form',
                screen: 'TestForm',
                fields: [{ kind: 'value', id: 'txtName', value: 'Alice' }],
              },
            },
          ),
        DkCloudValidationError,
      );

      const state = await page.evaluate(() => {
        const win = window as unknown as { __blurred?: boolean; __saved?: boolean };
        return { blurred: Boolean(win.__blurred), saved: Boolean(win.__saved) };
      });
      assert.equal(state.blurred, true);
      assert.equal(state.saved, false);
      assert.equal(dispatched, false);
    } finally {
      await session.close();
    }
  });

  test('dispatchWrite refuses deviceDeletePanel whose confirm submit label changed before click', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.setContent(`
        <div id="pnlDel">
          Prompt text
          <input id="btnNo" type="submit" value="Yes" onclick="window.__confirmed = true;" />
          <input id="btnCancel" type="submit" value="Cancel" />
        </div>
      `);
      let dispatched = false;
      await assert.rejects(
        () =>
          dispatchWrite(
            page,
            { kind: 'click', locator: page.locator('#btnNo') },
            {
              action: 'clicking vendor delete confirm',
              startTimeoutMs: 2_000,
              answerTimeoutMs: 2_000,
              expectedSuccessMessage: { selector: '#lblMsg', text: '' },
              onDispatch: () => {
                dispatched = true;
              },
              finalCheck: {
                kind: 'deviceDeletePanel',
                panelId: 'pnlDel',
                expectedText: 'Prompt text',
                confirmButtonId: 'btnNo',
                confirmButtonLabel: 'No',
                cancelButtonId: 'btnCancel',
                cancelButtonLabel: 'Cancel',
              },
            },
          ),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'unexpected_device_delete_panel',
      );
      const confirmed = await page.evaluate(() =>
        Boolean((window as unknown as { __confirmed?: boolean }).__confirmed),
      );
      assert.equal(confirmed, false);
      assert.equal(dispatched, false);
    } finally {
      await session.close();
    }
  });

  test('waitForAsyncPostBack starts noBeginTimeoutMs after trigger returns and marks page unusable on timeout', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      // 1) A slow trigger taking longer than noBeginTimeoutMs must NOT expire before returning.
      await waitForAsyncPostBack(
        page,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
          await page.evaluate(() => {
            window.__fireEndRequest?.(null, 10);
          });
        },
        { timeoutMs: 5_000, noBeginTimeoutMs: 40 },
      );

      // 2) After trigger returns with no beginRequest, fail fast and mark the page unusable.
      await page.evaluate(() => {
        const win = window as unknown as {
          __registerGrid: (
            id: string,
            cols: string[],
            rows: Array<Record<string, unknown>>,
          ) => void;
        };
        const tbl = document.createElement('table');
        tbl.id = 'grdNoBegin';
        tbl.innerHTML =
          '<tbody data-ig="x:nb|mkr:rows"><tr data-rowkey="nb1"><td>NoPostback</td></tr></tbody>';
        document.body.appendChild(tbl);
        win.__registerGrid('grdNoBegin', ['ID', 'Name'], [{ ID: 'nb1', Name: 'NoPostback' }]);
        const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance();
        if (prm) {
          (
            prm as unknown as {
              add_beginRequest: (fn: () => void) => void;
              remove_beginRequest: (fn: () => void) => void;
            }
          ).add_beginRequest = () => {};
          (
            prm as unknown as { remove_beginRequest: (fn: () => void) => void }
          ).remove_beginRequest = () => {};
        }
      });
      const start = Date.now();
      await assert.rejects(
        () => selectGridRowByKey(page, 'grdNoBegin', { kind: 'column', name: 'ID' }, 'nb1', 10_000),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'selection_no_postback',
      );
      const elapsedMs = Date.now() - start;
      assert.ok(elapsedMs < 5_000, `Expected fast no-begin failure, took ${elapsedMs}ms`);
      // Page must now be unusable so no late postback can leak into another action.
      await assert.rejects(
        () => readWebDataGrid(page, 'grdNoBegin', { columns: ['ID', 'Name'] }),
        (err: unknown) => err instanceof Error && /unusable/i.test(err.message),
      );
    } finally {
      await session.close();
    }
  });

  test('strict post-write message clearing, exact target matching, and non-target checks', async () => {
    const runScenario = async (
      setup: {
        initial?: Record<string, string>;
        onClick?: Record<string, string>;
        onClickHtml?: Record<string, string>;
      },
      expectedSuccessMessage: { selector: string; text: string } | undefined,
      deferMessageCheck = false,
      repeat = false,
    ): Promise<Record<string, string>> => {
      const session = await openMockSession(browser, portal.baseUrl);
      try {
        const page = session.getPage();
        await page.evaluate((cfg) => {
          document.body.innerHTML =
            '<span id="lblMsg"></span>' +
            '<span id="lblSysInfoMsg"></span>' +
            '<span id="lblHoldOpenMsg"></span>' +
            '<span id="tc_tpVendors_lblVendorsMsg"></span>' +
            '<button id="btnMsgTest" type="button">Save</button>';
          window.Page_IsValid = true;
          window.Page_Validators = [];
          for (const [id, text] of Object.entries(cfg.initial ?? {})) {
            const el = document.getElementById(id);
            if (el) {
              el.textContent = text;
            }
          }
          const btn = document.getElementById('btnMsgTest');
          if (btn) {
            btn.onclick = () => {
              for (const [id, text] of Object.entries(cfg.onClick ?? {})) {
                const el = document.getElementById(id);
                if (el) {
                  el.textContent = text;
                }
              }
              for (const [id, html] of Object.entries(cfg.onClickHtml ?? {})) {
                const el = document.getElementById(id);
                if (el) {
                  el.innerHTML = html;
                }
              }
              window.__fireEndRequest?.(null);
            };
          }
        }, setup);
        const opts = {
          action: 'message check scenario',
          startTimeoutMs: 5_000,
          answerTimeoutMs: 5_000,
          ...(expectedSuccessMessage !== undefined ? { expectedSuccessMessage } : {}),
          ...(deferMessageCheck ? { deferMessageCheck: true } : {}),
          finalCheck: NO_FIELD_FINAL_CHECK,
        };
        await dispatchWrite(page, { kind: 'click', locator: page.locator('#btnMsgTest') }, opts);
        if (repeat) {
          await dispatchWrite(page, { kind: 'click', locator: page.locator('#btnMsgTest') }, opts);
        }
        return await page.evaluate(() => {
          const out: Record<string, string> = {};
          for (const sel of [
            '#lblMsg',
            '#lblSysInfoMsg',
            '#lblHoldOpenMsg',
            '#tc_tpVendors_lblVendorsMsg',
          ]) {
            const el = document.querySelector(sel);
            if (el) {
              out[sel] = el.textContent ?? '';
            }
          }
          return out;
        });
      } finally {
        await session.close();
      }
    };

    // Same text twice in a row passes after pre-click clearing each time.
    await runScenario(
      {
        initial: { lblSysInfoMsg: 'System Information Saved' },
        onClick: { lblSysInfoMsg: 'System Information Saved' },
      },
      { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
      false,
      true,
    );

    // Old text without refresh fails with missing_postback_message.
    await assert.rejects(
      () =>
        runScenario(
          { initial: { lblSysInfoMsg: 'System Information Saved' } },
          { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.details?.reason === 'missing_postback_message',
    );

    // Wrong non-empty text on the required label fails with unexpected_postback_message.
    const vendorSaved = PRODUCTION_PORTAL_CONTRACT.acceptedSuccessMessages.vendorSaved;
    assert.ok(vendorSaved !== null);
    await assert.rejects(
      () =>
        runScenario(
          { onClick: { tc_tpVendors_lblVendorsMsg: 'Error: duplicate directory code' } },
          vendorSaved,
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError &&
        err.details?.reason === 'unexpected_postback_message' &&
        err.details?.selector === vendorSaved.selector,
    );

    // Right text in the wrong label fails with missing_postback_message.
    await assert.rejects(
      () =>
        runScenario(
          { onClick: { lblMsg: 'System Information Saved' } },
          { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.details?.reason === 'missing_postback_message',
    );

    // Target success plus a new error in another label fails with unexpected_postback_message.
    await assert.rejects(
      () =>
        runScenario(
          {
            onClick: {
              lblSysInfoMsg: 'System Information Saved',
              lblMsg: 'Error: busy',
            },
          },
          { selector: '#lblSysInfoMsg', text: 'System Information Saved' },
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError &&
        err.details?.reason === 'unexpected_postback_message' &&
        err.details?.selector === '#lblMsg',
    );

    // New text in a page-specific label under an empty contract fails closed.
    await assert.rejects(
      () =>
        runScenario(
          { onClick: { lblSysInfoMsg: 'Unexpected notice' } },
          { selector: '#lblSysInfoMsg', text: '' },
        ),
      (err: unknown) =>
        err instanceof DkCloudTransportError &&
        err.details?.reason === 'unexpected_postback_message' &&
        err.details?.selector === '#lblSysInfoMsg',
    );

    // Unchanged old 'Vendor Saved' during card delete passes and is not cleared.
    const vendorAfter = await runScenario(
      { initial: { tc_tpVendors_lblVendorsMsg: 'Vendor Saved' } },
      { selector: '#tc_tpVendors_lblVendorsMsg', text: '' },
    );
    assert.equal(vendorAfter['#tc_tpVendors_lblVendorsMsg'], 'Vendor Saved');

    // Hold Open <br> normalization collapses literal newlines to a space and adds none at <br>.
    await runScenario(
      {
        onClickHtml: {
          lblHoldOpenMsg:
            "Hold\nOpen Information Saved to Cloud Database.<br>Use the 'Snd Data' button above to send to Entry System.",
        },
      },
      {
        selector: '#lblHoldOpenMsg',
        text: "Hold Open Information Saved to Cloud Database.Use the 'Snd Data' button above to send to Entry System.",
      },
    );

    // deferMessageCheck callers clear nothing before click.
    const deferredAfter = await runScenario(
      { initial: { lblMsg: 'Keep this receipt' } },
      undefined,
      true,
    );
    assert.equal(deferredAfter['#lblMsg'], 'Keep this receipt');
  });
});
