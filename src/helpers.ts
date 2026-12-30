import type { BrowserContext, Page } from "playwright-core";

export type TreeSection =
  | "EntrySystems"
  | "ScheduledTransfers"
  | "Resident"
  | "SysInfo"
  | "HoldOpen"
  | "Security"
  | "AntiPass"
  | "Transactions";

declare global {
  interface Window {
    __dkPendingPostBack?: Promise<{ error: string | null }>;
    __dkPostBackCancel?: () => void;
    Sys?: {
      WebForms?: {
        PageRequestManager?: {
          getInstance(): {
            add_endRequest(
              fn: (
                sender: unknown,
                args: { get_error(): Error | null; set_errorHandled(handled: boolean): void }
              ) => void
            ): void;
            remove_endRequest(fn: unknown): void;
            get_isInAsyncPostBack(): boolean;
          };
        };
      };
      Application?: {
        getComponents(): Array<{ get_id(): string }>;
      };
    };
    $find?: (id: string) => InfragisticsGrid | null;
    PageMethods?: {
      getServerMsgStatus(
        guid: string,
        userId: string,
        onSuccess: (res: string) => void,
        onFailed: (err: { get_message?: () => string }) => void
      ): void;
    };
  }
}

interface InfragisticsColumn {
  get_key(): string;
  get_headerText(): string;
  get_hidden(): boolean;
}

interface InfragisticsCell {
  get_value(): unknown;
  set_value(value: unknown): void;
}

interface InfragisticsRow {
  get_dataKey(): unknown[];
  get_element(): HTMLElement;
  get_cellByColumnKey(key: string): InfragisticsCell | null;
}

interface InfragisticsPaging {
  get_pageIndex(): number;
  get_pageCount(): number;
  get_pageSize(): number;
  set_pageIndex(index: number): void;
}

interface InfragisticsEditingCore {
  commit(): void;
}

interface InfragisticsGrid {
  get_columns(): {
    get_length(): number;
    get_column(index: number): InfragisticsColumn;
  };
  get_rows(): {
    get_length(): number;
    get_row(index: number): InfragisticsRow;
  };
  get_behaviors(): {
    get_paging?: () => InfragisticsPaging | null;
    get_editingCore?: () => InfragisticsEditingCore | null;
  };
}

/**
 * Resets DK Cloud's unsaved-changes flag so navigation won't trigger a blocking window.confirm().
 */
export async function clearUpdateWarning(page: Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.getElementById("hdnUpdateWarning") as HTMLInputElement | null;
    if (el) el.value = "n";
  });
}

/**
 * Executes an action that triggers an ASP.NET AJAX UpdatePanel async postback
 * and waits cleanly for PageRequestManager's endRequest event.
 */
export async function waitForAsyncPostBack(
  page: Page,
  trigger: () => Promise<void>,
  timeoutMs = 30000
): Promise<void> {
  await page.evaluate((ms: number) => {
    const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance();
    if (!prm) {
      window.__dkPendingPostBack = Promise.resolve({ error: null });
      window.__dkPostBackCancel = () => {};
      return;
    }
    const prmInstance = prm;

    let settled = false;
    window.__dkPendingPostBack = new Promise<{ error: string | null }>((resolve) => {
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          prmInstance.remove_endRequest(onEnd);
          resolve({ error: `ASP.NET async postback timed out after ${ms}ms` });
        }
      }, ms);

      function onEnd(
        _sender: unknown,
        args: { get_error(): Error | null; set_errorHandled(handled: boolean): void }
      ) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          prmInstance.remove_endRequest(onEnd);
          const err = args.get_error();
          if (err) {
            args.set_errorHandled(true);
            resolve({ error: err.message || String(err) });
          } else {
            resolve({ error: null });
          }
        }
      }

      window.__dkPostBackCancel = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          prmInstance.remove_endRequest(onEnd);
          resolve({ error: null });
        }
      };

      prmInstance.add_endRequest(onEnd);
    });
  }, timeoutMs);

  try {
    await trigger();
    let res: { error: string | null } = { error: null };
    try {
      res = await page.evaluate(async () => {
        const p = window.__dkPendingPostBack;
        window.__dkPendingPostBack = undefined;
        window.__dkPostBackCancel = undefined;
        return p ? await p : { error: null };
      });
    } catch (evalErr) {
      const msg = evalErr instanceof Error ? evalErr.message : String(evalErr);
      // ASP.NET UpdatePanels frequently respond with a `pageRedirect` (e.g. SendData /
      // ReceiveTransactions -> DataComm status page), which destroys the old JS context.
      if (
        msg.includes("Execution context was destroyed") ||
        msg.includes("Cannot find context") ||
        msg.includes("Frame was detached")
      ) {
        if (!page.isClosed()) {
          await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
          await page
            .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 5000) })
            .catch(() => {});
        }
        return;
      }
      throw evalErr;
    }
    if (res.error) {
      throw new Error(res.error);
    }
  } catch (err) {
    if (!page.isClosed()) {
      await page
        .evaluate(() => {
          window.__dkPostBackCancel?.();
          window.__dkPendingPostBack = undefined;
          window.__dkPostBackCancel = undefined;
        })
        .catch(() => {});
    }
    throw err;
  }
}

/**
 * Reads all rows from an Infragistics WebDataGrid via `$find(gridId)`.
 * Includes hidden columns (such as ID and ExtraDevices) and optionally walks all pages.
 */
export async function readWebDataGrid<T extends Record<string, unknown> = Record<string, unknown>>(
  page: Page,
  gridId: string,
  options: { allPages?: boolean; timeoutMs?: number } = {}
): Promise<T[]> {
  const { allPages = true, timeoutMs = 30000 } = options;

  const readCurrentPage = async (): Promise<{
    rows: T[];
    pageIndex: number;
    pageCount: number;
  }> => {
    return page.evaluate((id: string) => {
      const grid = window.$find?.(id);
      if (!grid) {
        return { rows: [], pageIndex: 0, pageCount: 1 };
      }

      const cols: string[] = [];
      const colCollection = grid.get_columns();
      for (let i = 0; i < colCollection.get_length(); i++) {
        cols.push(colCollection.get_column(i).get_key());
      }

      const rows: Record<string, unknown>[] = [];
      const rowCollection = grid.get_rows();
      for (let r = 0; r < rowCollection.get_length(); r++) {
        const row = rowCollection.get_row(r);
        const obj: Record<string, unknown> = {};
        for (const key of cols) {
          obj[key] = row.get_cellByColumnKey(key)?.get_value() ?? "";
        }
        rows.push(obj);
      }

      const paging = grid.get_behaviors()?.get_paging?.();
      const pageIndex = paging ? paging.get_pageIndex() : 0;
      const pageCount = paging ? Math.max(1, paging.get_pageCount()) : 1;

      return { rows, pageIndex, pageCount };
    }, gridId) as Promise<{ rows: T[]; pageIndex: number; pageCount: number }>;
  };

  let first = await readCurrentPage();
  if (allPages && first.pageCount > 1 && first.pageIndex > 0) {
    await waitForAsyncPostBack(
      page,
      async () => {
        await page.evaluate((id: string) => {
          const paging = window.$find?.(id)?.get_behaviors()?.get_paging?.();
          if (!paging) throw new Error(`Paging behavior not found on ${id}`);
          paging.set_pageIndex(0);
        }, gridId);
      },
      timeoutMs
    );
    first = await readCurrentPage();
  }

  const allRows: T[] = [...first.rows];

  if (allPages && first.pageCount > 1) {
    for (let p = first.pageIndex + 1; p < first.pageCount; p++) {
      await waitForAsyncPostBack(
        page,
        async () => {
          await page.evaluate(
            ({ id, pageIdx }: { id: string; pageIdx: number }) => {
              const grid = window.$find?.(id);
              const paging = grid?.get_behaviors()?.get_paging?.();
              if (!paging) throw new Error(`Paging behavior not found on ${id}`);
              paging.set_pageIndex(pageIdx);
            },
            { id: gridId, pageIdx: p }
          );
        },
        timeoutMs
      );
      const next = await readCurrentPage();
      allRows.push(...next.rows);
    }
  }

  return allRows;
}

/**
 * Sets a boolean checkbox cell inside an Infragistics WebDataGrid and commits via EditingCore.
 * Used by SendData.aspx (SendNow), ReceiveTransactions.aspx (ReceiveNow),
 * AllowUpload.aspx (AllowUpload), ExportResidentsCSV.aspx (Export), and Scheduled Transfers.
 */
export async function setGridCheckboxCell(
  page: Page,
  gridId: string,
  rowKey: string,
  columnKey: string,
  value: boolean,
  options: { commit?: boolean; timeoutMs?: number } = {}
): Promise<void> {
  const { commit = true, timeoutMs = 30000 } = options;

  const setAndMaybeCommit = async () => {
    const matched = await page.evaluate(
      ({
        id,
        targetKey,
        colKey,
        val,
        doCommit,
      }: {
        id: string;
        targetKey: string;
        colKey: string;
        val: boolean;
        doCommit: boolean;
      }) => {
        const grid = window.$find?.(id);
        if (!grid) throw new Error(`Infragistics grid "${id}" not found`);
        const rows = grid.get_rows();
        for (let i = 0; i < rows.get_length(); i++) {
          const row = rows.get_row(i);
          const dk = row.get_dataKey?.()?.[0];
          const entrySysId = row.get_cellByColumnKey?.("EntrySystemID")?.get_value();
          const idCol = row.get_cellByColumnKey?.("ID")?.get_value();
          if (
            String(dk) === String(targetKey) ||
            String(entrySysId) === String(targetKey) ||
            String(idCol) === String(targetKey)
          ) {
            const cell = row.get_cellByColumnKey(colKey);
            if (!cell) throw new Error(`Column "${colKey}" not found in grid "${id}"`);
            cell.set_value(val);
            if (doCommit) {
              const ec = grid.get_behaviors()?.get_editingCore?.();
              if (!ec) throw new Error(`EditingCore not available on grid "${id}"`);
              ec.commit();
            }
            return true;
          }
        }
        return false;
      },
      { id: gridId, targetKey: rowKey, colKey: columnKey, val: value, doCommit: commit }
    );

    if (!matched) {
      throw new Error(`Row key "${rowKey}" not found in grid "${gridId}"`);
    }
  };

  if (commit) {
    await waitForAsyncPostBack(page, setAndMaybeCommit, timeoutMs);
  } else {
    await setAndMaybeCommit();
  }
}

/**
 * Clicks a row in an Infragistics WebDataGrid by its primary key (ID cell or dataKey)
 * using a real Playwright click and waits for the resulting async postback.
 */
export async function selectGridRowByKey(
  page: Page,
  gridId: string,
  rowKey: string,
  timeoutMs = 30000
): Promise<void> {
  const findOnCurrentPage = () =>
    page.evaluate(
      ({ id, key }: { id: string; key: string }) => {
        const grid = window.$find?.(id);
        if (!grid) return { match: null, pageIndex: 0, pageCount: 1 };
        const rows = grid.get_rows();
        const paging = grid.get_behaviors()?.get_paging?.();
        const pageIndex = paging ? paging.get_pageIndex() : 0;
        const pageCount = paging ? Math.max(1, paging.get_pageCount()) : 1;

        for (let i = 0; i < rows.get_length(); i++) {
          const row = rows.get_row(i);
          const dk = row.get_dataKey?.()?.[0];
          const idCell = row.get_cellByColumnKey?.("ID")?.get_value();
          const deviceIdCell = row.get_cellByColumnKey?.("DeviceID")?.get_value();
          const deviceCell = row.get_cellByColumnKey?.("Device")?.get_value();
          if (
            String(idCell) === String(key) ||
            String(deviceIdCell) === String(key) ||
            String(deviceCell) === String(key) ||
            String(dk) === String(key)
          ) {
            const el = row.get_element();
            const rowkeyAttr = el.getAttribute("data-rowkey");
            const tds = Array.from(el.querySelectorAll<HTMLElement>("td"));
            const visibleIdx = tds.findIndex(
              (td) => window.getComputedStyle(td).display !== "none" && td.offsetWidth > 0
            );
            return {
              match: {
                rowkeyAttr,
                rowIndex: i,
                tdIndex: visibleIdx >= 0 ? visibleIdx : 0,
              },
              pageIndex,
              pageCount,
            };
          }
        }
        return { match: null, pageIndex, pageCount };
      },
      { id: gridId, key: rowKey }
    );

  let found = await findOnCurrentPage();
  if (!found.match && found.pageCount > 1) {
    for (let p = 0; p < found.pageCount; p++) {
      if (p === found.pageIndex) continue;
      await waitForAsyncPostBack(
        page,
        async () => {
          await page.evaluate(
            ({ id, pageIdx }: { id: string; pageIdx: number }) => {
              const paging = window.$find?.(id)?.get_behaviors()?.get_paging?.();
              if (!paging) throw new Error(`Paging behavior not found on ${id}`);
              paging.set_pageIndex(pageIdx);
            },
            { id: gridId, pageIdx: p }
          );
        },
        timeoutMs
      );
      found = await findOnCurrentPage();
      if (found.match) break;
    }
  }

  if (!found.match) {
    throw new Error(`Row key "${rowKey}" not found in grid "${gridId}"`);
  }

  const match = found.match;
  const rowLocator = match.rowkeyAttr
    ? page.locator(`#${gridId} tr[data-rowkey='${match.rowkeyAttr}']`)
    : page.locator(`#${gridId} tbody[data-ig*="mkr:rows"] > tr`).nth(match.rowIndex);
  const cellLocator = rowLocator.locator("td").nth(match.tdIndex);

  await waitForAsyncPostBack(
    page,
    async () => {
      await cellLocator.scrollIntoViewIfNeeded();
      await cellLocator.click();
    },
    timeoutMs
  );
}

/**
 * Navigates the left `#tvw` TreeView to a specific section (optionally scoped to an entrySystemId).
 */
export async function navigateTree(
  page: Page,
  section: TreeSection,
  entrySystemId?: string,
  timeoutMs = 30000
): Promise<void> {
  await clearUpdateWarning(page);

  const check = await page.evaluate(
    ({ sec, sysId }: { sec: TreeSection; sysId?: string }) => {
      const markerMap: Record<TreeSection, string> = {
        EntrySystems: "#grdEntrySystemList",
        ScheduledTransfers: "#grdDataTransferSched",
        Resident: "#tc_tpResidents_grdResidents",
        SysInfo: "#ddlSysInfoMemory",
        HoldOpen: "#txtHoldOpenBeginTime_1",
        Security: "#ddlSecurityLevel",
        AntiPass: "#ddlTrueAntiPassBack",
        Transactions: "#grdTransactions, #btn_Transactions_Regular",
      };
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("#tvw a[href]"));
      const findByHref = (predicate: (href: string, text: string) => boolean) =>
        links.find((a) => predicate(a.getAttribute("href") ?? "", a.textContent?.trim() ?? ""));

      let target: HTMLAnchorElement | undefined;
      if (sec === "EntrySystems") {
        target = findByHref((h) => h.includes("'sEntrySys'"));
      } else if (sec === "ScheduledTransfers") {
        target = findByHref((h) => h.includes("'sSchedTrans'"));
      } else {
        const prefixMap: Record<Exclude<TreeSection, "EntrySystems" | "ScheduledTransfers">, string> = {
          Resident: "Resident_",
          SysInfo: "SysInfo_",
          HoldOpen: "HoldOpen_",
          Security: "Security_",
          AntiPass: "AntiPass_",
          Transactions: "Transactions_",
        };
        const prefix = prefixMap[sec];
        target = findByHref((h) => {
          if (!h.includes(prefix)) return false;
          if (sysId && !h.includes(`${prefix}${sysId}_`)) return false;
          if (sec === "SysInfo") {
            return (
              !h.includes("HoldOpen_") && !h.includes("Security_") && !h.includes("AntiPass_")
            );
          }
          return true;
        });
      }

      if (!target) return { found: false, alreadyLoaded: false, targetId: "" };
      const selectedNode =
        (document.getElementById("tvw_SelectedNode") as HTMLInputElement | null)?.value ?? "";
      const currentSysId =
        (document.getElementById("hdnEntrySystemID") as HTMLInputElement | null)?.value ?? "";
      const normalizedTargetId = target.id.replace(/i$/, "");
      const normalizedSelected = selectedNode.replace(/i$/, "");
      const hasMarker = Boolean(document.querySelector(markerMap[sec]));
      const isTopLevel = sec === "EntrySystems" || sec === "ScheduledTransfers";
      const systemMatches = !sysId || currentSysId === String(sysId);
      return {
        found: true,
        alreadyLoaded: Boolean(
          hasMarker &&
            (isTopLevel ||
              (systemMatches && normalizedSelected && normalizedSelected === normalizedTargetId))
        ),
        targetId: target.id,
      };
    },
    { sec: section, sysId: entrySystemId }
  );

  if (!check.found) {
    throw new Error(
      `Tree node "${section}"${entrySystemId ? ` for entry system ${entrySystemId}` : ""} not found`
    );
  }
  if (check.alreadyLoaded) {
    return;
  }

  await waitForAsyncPostBack(
    page,
    async () => {
      await page.evaluate((id: string) => {
        const el = document.getElementById(id) as HTMLElement | null;
        if (!el) throw new Error(`Tree link "#${id}" disappeared`);
        el.click();
      }, check.targetId);
    },
    timeoutMs
  );
}

/**
 * Opens a standalone DK Cloud popup `.aspx` page in a new Page on the same BrowserContext,
 * runs the callback, and always closes the popup page afterward.
 */
export async function withPopupPage<T>(
  context: BrowserContext,
  url: string,
  fn: (popup: Page) => Promise<T>,
  timeoutMs = 30000
): Promise<T> {
  const popup = await context.newPage();
  popup.setDefaultTimeout(timeoutMs);
  // Auto-accept alert/confirm dialogs on popups if any fire during clear/reset actions
  popup.on("dialog", (d) => d.accept().catch(() => {}));
  try {
    await popup.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await popup.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 10000) }).catch(() => {});
    return await fn(popup);
  } finally {
    await popup.close().catch(() => {});
  }
}

/**
 * Sets an HTML text/select input value and fires change/blur events so ASP.NET/Infragistics validators notice.
 */
export async function setInputValue(page: Page, id: string, value: string): Promise<void> {
  const ok = await page.evaluate(
    ({ elId, val }: { elId: string; val: string }) => {
      const el = document.getElementById(elId) as HTMLInputElement | HTMLSelectElement | null;
      if (!el) return false;
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    { elId: id, val: value }
  );
  if (!ok) {
    throw new Error(`Input "#${id}" not found`);
  }
}

/**
 * Sets a checkbox's checked state reliably.
 */
export async function setCheckboxValue(page: Page, id: string, checked: boolean): Promise<void> {
  const ok = await page.evaluate(
    ({ elId, val }: { elId: string; val: boolean }) => {
      const el = document.getElementById(elId) as HTMLInputElement | null;
      if (!el) return false;
      if (el.checked !== val) {
        el.checked = val;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return true;
    },
    { elId: id, val: checked }
  );
  if (!ok) {
    throw new Error(`Checkbox "#${id}" not found`);
  }
}
