import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  clearUpdateWarning,
  navigateTree,
  readWebDataGrid,
  selectGridRowByKey,
  setCheckboxValue,
  setGridCheckboxCell,
  setInputValue,
  waitForAsyncPostBack,
  withPopupPage,
} from "./helpers.js";
import { assertElevatorRef, assertMaxLength, FIELD_LIMITS } from "./limits.js";
import type {
  AllowUploadResult,
  AntiPassBackConfig,
  ChangeLogEntry,
  ChangePhoneMasterCodeInput,
  DataCommHistoryEntry,
  DaysOfWeek,
  DeviceAssociationEntry,
  DoorKingCdpOptions,
  DoorKingLoginOptions,
  ElevatorReferenceEntry,
  EntrySystem,
  EntrySystemStats,
  FacilityCodesConfig,
  FullSystemSnapshot,
  HolidayEntry,
  HolidayScheduleConfig,
  HoldOpenSlot,
  PreferencesConfig,
  ReceiveTransactionsResult,
  RelayConfig,
  RelayControlState,
  RelayElevatorMatrix,
  RelaysPageConfig,
  RelayToneConfig,
  Resident,
  ResidentDevice,
  ResidentDeviceInput,
  ResidentInput,
  ResidentSearchQuery,
  ResidentSettings,
  ScheduledTransfersData,
  ScheduledTransferSlot,
  ScheduledTransferSystem,
  SecurityLevelConfig,
  SendDataOptions,
  SendDataResult,
  ServerMessageResult,
  SessionContext,
  SessionLogEntry,
  SystemInfo,
  SystemInfoUpdate,
  SystemMessageConfig,
  TransactionRecord,
  UpdateRelaysOptions,
  Vendor,
  VendorInput,
  WaitForIdleOptions,
} from "./types.js";

const DEFAULT_BASE_URL = "https://access.doorking.com";
const DEFAULT_TIMEOUT_MS = 30000;

function toStringArray(ids: string | string[]): string[] {
  return Array.isArray(ids) ? ids.map(String) : [String(ids)];
}

export class DoorKingClient {
  private readonly browser: Browser;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly ownsBrowser: boolean;

  private constructor(params: {
    browser: Browser;
    context: BrowserContext;
    page: Page;
    baseUrl: string;
    timeoutMs: number;
    ownsBrowser: boolean;
  }) {
    this.browser = params.browser;
    this.context = params.context;
    this.page = params.page;
    this.baseUrl = params.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = params.timeoutMs;
    this.ownsBrowser = params.ownsBrowser;
  }

  /**
   * Launches a browser and logs into DoorKing DK Cloud using username & password.
   */
  static async login(options: DoorKingLoginOptions): Promise<DoorKingClient> {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const headless = options.headless ?? true;

    const defaultArgs: string[] = [];
    if (process.platform === "linux") {
      defaultArgs.push("--disable-dev-shm-usage");
      if (typeof process.getuid === "function" && process.getuid() === 0) {
        defaultArgs.push("--no-sandbox", "--disable-setuid-sandbox");
      }
    }
    const args = options.launchArgs ?? defaultArgs;

    let browser: Browser;
    if (options.executablePath) {
      browser = await chromium.launch({ headless, executablePath: options.executablePath, args });
    } else if (options.channel) {
      browser = await chromium.launch({ headless, channel: options.channel, args });
    } else {
      // Auto-detect: Playwright bundled Chromium -> Chrome -> Edge -> common Linux Chromium paths
      const candidates: Array<Parameters<typeof chromium.launch>[0]> = [
        { headless, args },
        { headless, channel: "chrome", args },
        { headless, channel: "msedge", args },
      ];
      if (process.platform === "linux") {
        for (const p of [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
        ]) {
          if (fs.existsSync(p)) {
            candidates.push({ headless, executablePath: p, args });
          }
        }
      }

      let launched: Browser | undefined;
      let lastErr: unknown;
      for (const candidate of candidates) {
        try {
          launched = await chromium.launch(candidate);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!launched) {
        throw new Error(
          `Failed to launch Chromium/Chrome. Install Playwright Chromium ("npx playwright-core install chromium --with-deps") or pass executablePath. Last error: ${
            lastErr instanceof Error ? lastErr.message : String(lastErr)
          }`
        );
      }
      browser = launched;
    }

    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    try {
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      await page.fill("#body_txtUserID", options.username);
      await page.fill("#body_txtPassword", options.password);

      await Promise.all([
        page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }),
        page.click("#body_btnLogin"),
      ]);

      // Wait briefly for redirect to EntrySystemManager.aspx or an error message in #body_lblMsg
      await page
        .waitForFunction(
          () => {
            if (location.pathname.toLowerCase().includes("entrysystemmanager.aspx")) return true;
            const err = document.getElementById("body_lblMsg")?.textContent?.trim();
            return Boolean(err && err.length > 0);
          },
          undefined,
          { timeout: timeoutMs }
        )
        .catch(() => {});

      if (!page.url().toLowerCase().includes("entrysystemmanager.aspx")) {
        const msg =
          (await page.locator("#body_lblMsg").textContent().catch(() => ""))?.trim() ||
          `Login did not reach EntrySystemManager.aspx (current URL: ${page.url()})`;
        throw new Error(`DoorKing login failed: ${msg}`);
      }

      await page.waitForSelector("#hdnUser_GUID", { state: "attached", timeout: timeoutMs });
      await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 15000) }).catch(() => {});
      await page
        .waitForFunction(
          () => Boolean(window.Sys?.WebForms?.PageRequestManager && window.$find?.("grdEntrySystemList")),
          undefined,
          { timeout: Math.min(timeoutMs, 15000) }
        )
        .catch(() => {});

      return new DoorKingClient({
        browser,
        context,
        page,
        baseUrl,
        timeoutMs,
        ownsBrowser: true,
      });
    } catch (err) {
      await browser.close().catch(() => {});
      throw err;
    }
  }

  /**
   * Connects to an already-logged-in Chrome/Edge instance running with --remote-debugging-port.
   */
  static async connectOverCDP(options: DoorKingCdpOptions): Promise<DoorKingClient> {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const browser = await chromium.connectOverCDP(options.cdpUrl);
    const contexts = browser.contexts();
    let targetContext: BrowserContext | undefined;
    let targetPage: Page | undefined;

    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        if (p.url().toLowerCase().includes("entrysystemmanager.aspx")) {
          targetContext = ctx;
          targetPage = p;
          break;
        }
      }
      if (targetPage) break;
    }

    if (!targetPage || !targetContext) {
      throw new Error(
        `No open EntrySystemManager.aspx tab found at ${options.cdpUrl}. Log into DK Cloud first.`
      );
    }

    targetPage.setDefaultTimeout(timeoutMs);

    return new DoorKingClient({
      browser,
      context: targetContext,
      page: targetPage,
      baseUrl,
      timeoutMs,
      ownsBrowser: false,
    });
  }

  /**
   * Returns the underlying Playwright Page for advanced custom scripting.
   */
  getPage(): Page {
    return this.page;
  }

  /**
   * Reads the current authenticated session metadata from hidden inputs on EntrySystemManager.aspx.
   */
  async getSessionContext(): Promise<SessionContext> {
    return this.page.evaluate(() => {
      const val = (id: string) =>
        (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
      return {
        userId: val("hdnUser_UserID"),
        guid: val("hdnUser_GUID"),
        timezone: val("hdnTimezone"),
        timezoneId: val("hdnTimezoneID"),
        localUser: val("hdnLocalUser").toLowerCase() === "true",
      };
    });
  }

  private async buildPopupUrl(
    path: string,
    extraParams: Record<string, string> = {}
  ): Promise<string> {
    const session = await this.getSessionContext();
    const params = new URLSearchParams({
      user: session.userId,
      guid: session.guid,
      ...extraParams,
    });
    return `${this.baseUrl}/${path.replace(/^\/+/, "")}?${params.toString()}`;
  }

  /**
   * Logs out of DK Cloud by clicking #imgBtnLogout and waiting for redirect off EntrySystemManager.aspx.
   */
  async logout(): Promise<void> {
    await clearUpdateWarning(this.page);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#imgBtnLogout"),
      this.timeoutMs
    );
    await this.page
      .waitForFunction(
        () => !location.pathname.toLowerCase().includes("entrysystemmanager.aspx"),
        undefined,
        { timeout: Math.min(this.timeoutMs, 10000) }
      )
      .catch(() => {});
  }

  /**
   * Closes the launched browser (or disconnects cleanly if attached over CDP).
   */
  async close(): Promise<void> {
    if (this.ownsBrowser) {
      await this.browser.close();
    } else {
      await this.browser.close().catch(() => {});
    }
  }

  // ===========================================================================
  // ENTRY SYSTEMS
  // ===========================================================================

  async getEntrySystems(): Promise<EntrySystem[]> {
    await navigateTree(this.page, "EntrySystems", undefined, this.timeoutMs);
    const rows = await readWebDataGrid(this.page, "grdEntrySystemList", {
      allPages: true,
      timeoutMs: this.timeoutMs,
    });
    return rows.map((r) => ({
      id: String(r.ID ?? ""),
      entrySystemName: String(r.EntrySystemName ?? ""),
      contactName: String(r.ContactName ?? ""),
      contactPhone: String(r.ContactPhone ?? ""),
      systemPhone: String(r.SystemPhone ?? ""),
      masterCode: String(r.MasterCode ?? ""),
      permission: String(r.Permission ?? ""),
      status: String(r.Status ?? ""),
      ownerName: String(r.OwnerName ?? ""),
    }));
  }

  // ===========================================================================
  // RESIDENTS, DEVICES & VENDORS
  // ===========================================================================

  private async ensureResidentTab(tab: "resident" | "vendor"): Promise<void> {
    const tabId = tab === "resident" ? "#__tab_tc_tpResidents" : "#__tab_tc_tpVendors";
    if ((await this.page.locator(tabId).count()) > 0) {
      await this.page.click(tabId);
    }
  }

  async getResidents(entrySystemId: string): Promise<Resident[]> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    const rows = await readWebDataGrid(this.page, "tc_tpResidents_grdResidents", {
      allPages: true,
      timeoutMs: this.timeoutMs,
    });
    return rows.map((r) => ({
      id: String(r.ID ?? ""),
      name: String(r.Name ?? ""),
      hide: Boolean(r.Hide),
      areaCode: String(r.AreaCode ?? ""),
      phone: String(r.Phone ?? ""),
      directoryCode: String(r.DirectoryCode ?? ""),
      entryCode: String(r.EntryCode ?? ""),
      securityLevel: String(r.SecurityLevel ?? ""),
      deviceType: String(r.DeviceType ?? ""),
      device: String(r.Device ?? ""),
      multiDevice: String(r.MultiDevice ?? ""),
      floor: String(r.Floor ?? ""),
      elevatorRefno: (r.ElevatorRefno as string | number) ?? "",
      notes: String(r.Notes ?? ""),
      extraDevices: String(r.ExtraDevices ?? ""),
    }));
  }

  async getResidentDevices(entrySystemId: string, residentId: string): Promise<ResidentDevice[]> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    try {
      const rows = await readWebDataGrid(this.page, "tc_tpResidents_grdResidentDeviceList", {
        allPages: true,
        timeoutMs: this.timeoutMs,
      });
      return rows.map((r) => ({
        residentId: String(r.ResidentID ?? residentId),
        deviceId: String(r.DeviceID ?? ""),
        deviceType: String(r.DeviceType ?? ""),
        device: String(r.Device ?? ""),
        notes: String(r.Notes ?? ""),
      }));
    } finally {
      const hasCancel = await this.page.locator("#tc_tpResidents_btn_Resident_Cancel").count();
      if (hasCancel > 0) {
        await waitForAsyncPostBack(
          this.page,
          () => this.page.click("#tc_tpResidents_btn_Resident_Cancel"),
          this.timeoutMs
        );
      }
    }
  }

  private async assertLiveInputMaxLength(fieldName: string, inputId: string, value: string | undefined): Promise<void> {
    if (value === undefined) return;
    const liveMax = await this.page.evaluate((id: string) => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? el.maxLength : -1;
    }, inputId);
    if (liveMax > 0 && value.length > liveMax) {
      throw new RangeError(
        `${fieldName} exceeds this entry system's live input maxLength of ${liveMax} characters (got ${value.length}: ${JSON.stringify(value)}).`
      );
    }
  }

  private async fillResidentForm(input: ResidentInput): Promise<void> {
    assertMaxLength("resident.name", input.name, FIELD_LIMITS.resident.name);
    assertMaxLength("resident.areaCode", input.areaCode, FIELD_LIMITS.resident.areaCode);
    assertMaxLength("resident.phone", input.phone, FIELD_LIMITS.resident.phone);
    assertMaxLength("resident.directoryCode", input.directoryCode, FIELD_LIMITS.resident.directoryCode);
    await this.assertLiveInputMaxLength("resident.directoryCode", "tc_tpResidents_txtResident_DirectoryCode", input.directoryCode);
    assertMaxLength("resident.entryCode", input.entryCode, FIELD_LIMITS.resident.entryCode);
    assertMaxLength("resident.securityLevel", input.securityLevel, FIELD_LIMITS.resident.securityLevel);
    assertMaxLength("resident.floor", input.floor, FIELD_LIMITS.resident.floor);
    assertElevatorRef(input.elevatorRefno);
    assertMaxLength("resident.notes", input.notes, FIELD_LIMITS.resident.notes);

    if (input.name !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_Name", input.name);
    }
    if (input.hide !== undefined) {
      await setCheckboxValue(this.page, "tc_tpResidents_chkResident_Hide", input.hide);
    }
    if (input.areaCode !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_AreaCode", input.areaCode);
    }
    if (input.phone !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_PhoneNumber", input.phone);
    }
    if (input.directoryCode !== undefined) {
      await setInputValue(
        this.page,
        "tc_tpResidents_txtResident_DirectoryCode",
        input.directoryCode
      );
    }
    if (input.entryCode !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_EntryCode", input.entryCode);
    }
    if (input.securityLevel !== undefined) {
      await setInputValue(
        this.page,
        "tc_tpResidents_txtResident_SecurityLevel",
        input.securityLevel
      );
    }
    if (input.floor !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_Floor", input.floor);
    }
    if (input.elevatorRefno !== undefined) {
      await setInputValue(
        this.page,
        "tc_tpResidents_txtResident_ElevatorRef",
        String(input.elevatorRefno)
      );
    }
    if (input.notes !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_Notes", input.notes);
    }
  }

  async addResident(
    entrySystemId: string,
    input: ResidentInput,
    initialDevice?: ResidentDeviceInput
  ): Promise<void> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_Add"),
      this.timeoutMs
    );
    await this.fillResidentForm(input);
    if (initialDevice) {
      assertMaxLength("device.device", initialDevice.device, FIELD_LIMITS.resident.device);
      assertMaxLength("device.notes", initialDevice.notes, FIELD_LIMITS.resident.deviceNotes);
      await setInputValue(this.page, "tc_tpResidents_txtResident_DeviceAdd", initialDevice.device);
      if (initialDevice.notes !== undefined) {
        await setInputValue(
          this.page,
          "tc_tpResidents_txtResident_DeviceNote",
          initialDevice.notes
        );
      }
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_Save"),
      this.timeoutMs
    );
  }

  async updateResident(
    entrySystemId: string,
    residentId: string,
    patch: ResidentInput
  ): Promise<void> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    await this.fillResidentForm(patch);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_Save"),
      this.timeoutMs
    );
  }

  async deleteResident(entrySystemId: string, residentId: string): Promise<void> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    const onDialog = (d: { accept(): Promise<void> }) => {
      d.accept().catch(() => {});
    };
    this.page.once("dialog", onDialog);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_Delete"),
      this.timeoutMs
    );
  }

  async addResidentDevice(
    entrySystemId: string,
    residentId: string,
    device: ResidentDeviceInput
  ): Promise<void> {
    assertMaxLength("device.device", device.device, FIELD_LIMITS.resident.device);
    assertMaxLength("device.notes", device.notes, FIELD_LIMITS.resident.deviceNotes);
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_DevAdd"),
      this.timeoutMs
    );
    await setInputValue(this.page, "tc_tpResidents_txtResident_DeviceAdd", device.device);
    if (device.notes !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_DeviceNote", device.notes);
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_DeviceAdd"),
      this.timeoutMs
    );
    const hasSave = await this.page.locator("#tc_tpResidents_btn_Resident_Save").count();
    if (hasSave > 0) {
      await waitForAsyncPostBack(
        this.page,
        () => this.page.click("#tc_tpResidents_btn_Resident_Save"),
        this.timeoutMs
      );
    }
  }

  /**
   * Updates an existing device on a resident by clicking it in grdResidentDeviceList,
   * modifying device number / notes, clicking Update, and saving.
   */
  async updateResidentDevice(
    entrySystemId: string,
    residentId: string,
    deviceIdOrNumber: string,
    patch: Partial<ResidentDeviceInput>
  ): Promise<void> {
    assertMaxLength("device.device", patch.device, FIELD_LIMITS.resident.device);
    assertMaxLength("device.notes", patch.notes, FIELD_LIMITS.resident.deviceNotes);
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidentDeviceList",
      deviceIdOrNumber,
      this.timeoutMs
    );
    if (patch.device !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_DeviceAdd", patch.device);
    }
    if (patch.notes !== undefined) {
      await setInputValue(this.page, "tc_tpResidents_txtResident_DeviceNote", patch.notes);
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_DeviceAdd"),
      this.timeoutMs
    );
    const hasSave = await this.page.locator("#tc_tpResidents_btn_Resident_Save").count();
    if (hasSave > 0) {
      await waitForAsyncPostBack(
        this.page,
        () => this.page.click("#tc_tpResidents_btn_Resident_Save"),
        this.timeoutMs
      );
    }
  }

  /**
   * Deletes an existing device from a resident by clicking it in grdResidentDeviceList
   * and clicking Delete.
   */
  async deleteResidentDevice(
    entrySystemId: string,
    residentId: string,
    deviceIdOrNumber: string
  ): Promise<void> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("resident");
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidents",
      residentId,
      this.timeoutMs
    );
    await selectGridRowByKey(
      this.page,
      "tc_tpResidents_grdResidentDeviceList",
      deviceIdOrNumber,
      this.timeoutMs
    );
    this.page.once("dialog", (d) => d.accept().catch(() => {}));
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpResidents_btn_Resident_DeviceDelete"),
      this.timeoutMs
    );
    // DK Cloud displays an in-page confirmation panel (e.g. #tc_tpResidents_btnNonEnabledDeviceDelete_Yes)
    const confirmYes = this.page.locator('input[id*="DeviceDelete_Yes"]').first();
    if ((await confirmYes.count()) > 0 && (await confirmYes.isVisible())) {
      await waitForAsyncPostBack(this.page, () => confirmYes.click(), this.timeoutMs);
    }
    const cancelBtn = this.page.locator("#tc_tpResidents_btn_Resident_Cancel");
    if ((await cancelBtn.count()) > 0 && (await cancelBtn.isVisible())) {
      await clearUpdateWarning(this.page);
      await waitForAsyncPostBack(this.page, () => cancelBtn.click(), this.timeoutMs).catch(() => {});
    }
  }

  async searchResidents(entrySystemId: string, query: ResidentSearchQuery): Promise<Resident[]> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_Search"),
      this.timeoutMs
    );

    const fieldMap: Array<[keyof ResidentSearchQuery, string]> = [
      ["name", "txtResidentNameSearch"],
      ["areaCode", "txtAreaCodeSearch"],
      ["phone", "txtPhoneNumberSearch"],
      ["directoryCode", "txtDirectoryCodeSearch"],
      ["entryCode", "txtEntryCodeSearch"],
      ["securityLevel", "txtSecurityLevelSearch"],
      ["deviceType", "txtTypeSearch"],
      ["deviceNumber", "txtDeviceNumberSearch"],
      ["floor", "txtFloorSearch"],
      ["elevatorRef", "txtElevatorRefSearch"],
      ["notes", "txtNoteSearch"],
    ];

    for (const [k, id] of fieldMap) {
      const val = query[k];
      if (val !== undefined) {
        await setInputValue(this.page, id, val);
      }
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btnResidentSearch"),
      this.timeoutMs
    );

    // Inspect whichever results grid is rendered after search
    const gridId = await this.page.evaluate(() => {
      const comps = window.Sys?.Application?.getComponents() ?? [];
      const found = comps.find((c) => c.get_id().toLowerCase().includes("search"));
      return found?.get_id() ?? "tc_tpResidents_grdResidents";
    });

    const rows = await readWebDataGrid(this.page, gridId, {
      allPages: true,
      timeoutMs: this.timeoutMs,
    });
    return rows.map((r) => ({
      id: String(r.ID ?? ""),
      name: String(r.Name ?? ""),
      hide: Boolean(r.Hide),
      areaCode: String(r.AreaCode ?? ""),
      phone: String(r.Phone ?? ""),
      directoryCode: String(r.DirectoryCode ?? ""),
      entryCode: String(r.EntryCode ?? ""),
      securityLevel: String(r.SecurityLevel ?? ""),
      deviceType: String(r.DeviceType ?? ""),
      device: String(r.Device ?? ""),
      multiDevice: String(r.MultiDevice ?? ""),
      floor: String(r.Floor ?? ""),
      elevatorRefno: (r.ElevatorRefno as string | number) ?? "",
      notes: String(r.Notes ?? ""),
      extraDevices: String(r.ExtraDevices ?? ""),
    }));
  }

  async getResidentSettings(entrySystemId: string): Promise<ResidentSettings> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_Settings"),
      this.timeoutMs
    );
    try {
      return await this.page.evaluate(() => ({
        residentHeader:
          (document.getElementById("txtResidentHeader") as HTMLInputElement | null)?.value ?? "",
        vendorHeader:
          (document.getElementById("txtVendorHeader") as HTMLInputElement | null)?.value ?? "",
      }));
    } finally {
      const hasClose = await this.page.locator("#btnResidentSettingsClose").count();
      if (hasClose > 0) {
        await waitForAsyncPostBack(
          this.page,
          () => this.page.click("#btnResidentSettingsClose"),
          this.timeoutMs
        );
      }
    }
  }

  async updateResidentSettings(
    entrySystemId: string,
    patch: Partial<ResidentSettings>
  ): Promise<void> {
    assertMaxLength("residentSettings.residentHeader", patch.residentHeader, FIELD_LIMITS.residentSettings.residentHeader);
    assertMaxLength("residentSettings.vendorHeader", patch.vendorHeader, FIELD_LIMITS.residentSettings.vendorHeader);
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_Settings"),
      this.timeoutMs
    );
    if (patch.residentHeader !== undefined) {
      await setInputValue(this.page, "txtResidentHeader", patch.residentHeader);
    }
    if (patch.vendorHeader !== undefined) {
      await setInputValue(this.page, "txtVendorHeader", patch.vendorHeader);
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btnResidentSettingsSave"),
      this.timeoutMs
    );
  }

  async getVendors(entrySystemId: string): Promise<Vendor[]> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("vendor");
    const rows = await readWebDataGrid(this.page, "tc_tpVendors_grdVendors", {
      allPages: true,
      timeoutMs: this.timeoutMs,
    });
    return rows.map((r) => ({
      id: String(r.ID ?? ""),
      name: String(r.Name ?? ""),
      directoryCode: String(r.DirectoryCode ?? ""),
      entryCode: String(r.EntryCode ?? ""),
      securityLevel: String(r.SecurityLevel ?? ""),
      deviceType: String(r.DeviceType ?? ""),
      device: String(r.Device ?? ""),
      multiDevice: String(r.MultiDevice ?? ""),
      floor: String(r.Floor ?? ""),
      elevatorRefno: (r.ElevatorRefno as string | number) ?? "",
      notes: String(r.Notes ?? ""),
      extraDevices: String(r.ExtraDevices ?? ""),
    }));
  }

  async addVendor(
    entrySystemId: string,
    input: VendorInput,
    initialDevice?: ResidentDeviceInput
  ): Promise<void> {
    assertMaxLength("vendor.name", input.name, FIELD_LIMITS.vendor.name);
    assertMaxLength("vendor.directoryCode", input.directoryCode, FIELD_LIMITS.vendor.directoryCode);
    assertMaxLength("vendor.entryCode", input.entryCode, FIELD_LIMITS.vendor.entryCode);
    assertMaxLength("vendor.securityLevel", input.securityLevel, FIELD_LIMITS.vendor.securityLevel);
    assertMaxLength("vendor.floor", input.floor, FIELD_LIMITS.vendor.floor);
    assertElevatorRef(input.elevatorRefno);
    assertMaxLength("vendor.notes", input.notes, FIELD_LIMITS.vendor.notes);
    if (initialDevice) {
      assertMaxLength("vendor.device", initialDevice.device, FIELD_LIMITS.vendor.device);
      assertMaxLength("vendor.deviceNotes", initialDevice.notes, FIELD_LIMITS.vendor.deviceNotes);
    }
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("vendor");
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_Resident_Add"),
      this.timeoutMs
    );

    if (input.name !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Name", input.name);
    }
    if (input.directoryCode !== undefined) {
      await this.assertLiveInputMaxLength(
        "vendor.directoryCode",
        "tc_tpVendors_txtVendor_DirectoryCode",
        input.directoryCode
      );
      await setInputValue(this.page, "tc_tpVendors_txtVendor_DirectoryCode", input.directoryCode);
    }
    if (input.entryCode !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_EntryCode", input.entryCode);
    }
    if (input.securityLevel !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_SecurityLevel", input.securityLevel);
    }
    if (input.floor !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Floor", input.floor);
    }
    if (input.elevatorRefno !== undefined) {
      await setInputValue(
        this.page,
        "tc_tpVendors_txtVendor_ElevatorRef",
        String(input.elevatorRefno)
      );
    }
    if (input.notes !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Notes", input.notes);
    }
    if (initialDevice) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_DeviceAdd", initialDevice.device);
      if (initialDevice.notes !== undefined) {
        await setInputValue(this.page, "tc_tpVendors_txtVendor_DeviceNote", initialDevice.notes);
      }
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpVendors_btn_Vendor_Save"),
      this.timeoutMs
    );
  }

  async updateVendor(
    entrySystemId: string,
    vendorId: string,
    patch: VendorInput
  ): Promise<void> {
    assertMaxLength("vendor.name", patch.name, FIELD_LIMITS.vendor.name);
    assertMaxLength("vendor.directoryCode", patch.directoryCode, FIELD_LIMITS.vendor.directoryCode);
    assertMaxLength("vendor.entryCode", patch.entryCode, FIELD_LIMITS.vendor.entryCode);
    assertMaxLength("vendor.securityLevel", patch.securityLevel, FIELD_LIMITS.vendor.securityLevel);
    assertMaxLength("vendor.floor", patch.floor, FIELD_LIMITS.vendor.floor);
    assertElevatorRef(patch.elevatorRefno);
    assertMaxLength("vendor.notes", patch.notes, FIELD_LIMITS.vendor.notes);
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("vendor");
    await selectGridRowByKey(this.page, "tc_tpVendors_grdVendors", vendorId, this.timeoutMs);

    if (patch.name !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Name", patch.name);
    }
    if (patch.directoryCode !== undefined) {
      await this.assertLiveInputMaxLength(
        "vendor.directoryCode",
        "tc_tpVendors_txtVendor_DirectoryCode",
        patch.directoryCode
      );
      await setInputValue(this.page, "tc_tpVendors_txtVendor_DirectoryCode", patch.directoryCode);
    }
    if (patch.entryCode !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_EntryCode", patch.entryCode);
    }
    if (patch.securityLevel !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_SecurityLevel", patch.securityLevel);
    }
    if (patch.floor !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Floor", patch.floor);
    }
    if (patch.elevatorRefno !== undefined) {
      await setInputValue(
        this.page,
        "tc_tpVendors_txtVendor_ElevatorRef",
        String(patch.elevatorRefno)
      );
    }
    if (patch.notes !== undefined) {
      await setInputValue(this.page, "tc_tpVendors_txtVendor_Notes", patch.notes);
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpVendors_btn_Vendor_Save"),
      this.timeoutMs
    );
  }

  async deleteVendor(entrySystemId: string, vendorId: string): Promise<void> {
    await navigateTree(this.page, "Resident", entrySystemId, this.timeoutMs);
    await this.ensureResidentTab("vendor");
    await selectGridRowByKey(this.page, "tc_tpVendors_grdVendors", vendorId, this.timeoutMs);
    this.page.once("dialog", (d) => d.accept().catch(() => {}));
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#tc_tpVendors_btn_Vendor_Delete"),
      this.timeoutMs
    );
  }

  async exportResidentsCsv(entrySystemIds: string | string[]): Promise<Buffer> {
    const ids = toStringArray(entrySystemIds);
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("ExportResidentsCSV.aspx", { tz: session.timezone });

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        await waitForAsyncPostBack(
          popup,
          () => popup.click("#btnClearAll"),
          this.timeoutMs
        ).catch(() => {});

        for (const id of ids) {
          await setGridCheckboxCell(popup, "grdExportResidents", id, "Export", true, {
            commit: true,
            timeoutMs: this.timeoutMs,
          });
        }

        const [download] = await Promise.all([
          popup.waitForEvent("download", { timeout: this.timeoutMs }),
          popup.click("#btnOK"),
        ]);

        const stream = await download.createReadStream();
        if (!stream) throw new Error("Failed to read CSV download stream");
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // SYSTEM INFORMATION, HOLD OPEN, SECURITY LEVEL, ANTI-PASSBACK
  // ===========================================================================

  async getSystemInfo(entrySystemId: string): Promise<SystemInfo> {
    await navigateTree(this.page, "SysInfo", entrySystemId, this.timeoutMs);
    return this.page.evaluate(() => {
      const val = (id: string) =>
        (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value ?? "";
      const chk = (id: string) =>
        Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);

      const relays: RelayToneConfig[] = ([0, 1, 2] as const).map((i) => ({
        relayIndex: i,
        momentary: val(`txtSysInfoMomentary_${i}`),
        hold: val(`txtSysInfoHold_${i}`),
        release: val(`txtSysInfoRelease_${i}`),
        hold1Hr: val(`txtSysInfoHold1Hr_${i}`),
        postal: chk(`chkSysInfoPostal${i}`),
        rotary: chk(`chkSysInfoRotary${i}`),
        entryCodeFrom: val(`txtSysInfoEntryCodeFrom${i}`).trim(),
        entryCodeTo: val(`txtSysInfoEntryCodeTo${i}`).trim(),
      }));

      return {
        memoryValueId: val("ddlSysInfoMemory"),
        talkTime: val("txtSysInfoTalkTime"),
        digitsInDirCode: val("ddlSysInfoDigitsInDirCode"),
        antiPassBackEnabled: chk("chkSysInfoAntiPassBack"),
        serviceTypeValueId: val("ddlSysInfoServiceType"),
        modelNumberValueId: val("ddlSysInfoModelNumber"),
        areaCodesValueId: val("ddlSysInfoAreaCodes"),
        dialFirst: val("txtSysInfoDialFirst"),
        relays,
        transactionsEnabled: chk("chkSysInfoTransactions"),
        interfaceWith: chk("chkSysInfoInterfaceWith"),
        trackerEnabled: chk("chkSysInfoTracker"),
        multipleSystems: chk("chkSysInfoMultipleSystems"),
        baudRateValueId: val("ddlSysInfoBaudRate"),
        timeZoneValueId: val("ddlSysInfoTimeZone"),
      };
    });
  }

  async updateSystemInfo(entrySystemId: string, patch: SystemInfoUpdate): Promise<void> {
    await navigateTree(this.page, "SysInfo", entrySystemId, this.timeoutMs);

    if (patch.talkTime !== undefined) {
      await setInputValue(this.page, "txtSysInfoTalkTime", patch.talkTime);
    }
    if (patch.antiPassBackEnabled !== undefined) {
      await setCheckboxValue(this.page, "chkSysInfoAntiPassBack", patch.antiPassBackEnabled);
    }
    if (patch.serviceTypeValueId !== undefined) {
      await setInputValue(this.page, "ddlSysInfoServiceType", patch.serviceTypeValueId);
    }
    if (patch.areaCodesValueId !== undefined) {
      await setInputValue(this.page, "ddlSysInfoAreaCodes", patch.areaCodesValueId);
    }
    if (patch.dialFirst !== undefined) {
      await setInputValue(this.page, "txtSysInfoDialFirst", patch.dialFirst);
    }
    if (patch.transactionsEnabled !== undefined) {
      await setCheckboxValue(this.page, "chkSysInfoTransactions", patch.transactionsEnabled);
    }
    if (patch.interfaceWith !== undefined) {
      await setCheckboxValue(this.page, "chkSysInfoInterfaceWith", patch.interfaceWith);
    }
    if (patch.trackerEnabled !== undefined) {
      await setCheckboxValue(this.page, "chkSysInfoTracker", patch.trackerEnabled);
    }
    if (patch.multipleSystems !== undefined) {
      await setCheckboxValue(this.page, "chkSysInfoMultipleSystems", patch.multipleSystems);
    }
    if (patch.baudRateValueId !== undefined) {
      await setInputValue(this.page, "ddlSysInfoBaudRate", patch.baudRateValueId);
    }
    if (patch.timeZoneValueId !== undefined) {
      await setInputValue(this.page, "ddlSysInfoTimeZone", patch.timeZoneValueId);
    }
    if (patch.relays) {
      for (const r of patch.relays) {
        const i = r.relayIndex;
        assertMaxLength(`systemInfo.relays[${i}].momentary`, r.momentary, FIELD_LIMITS.systemInfo.toneDigit);
        assertMaxLength(`systemInfo.relays[${i}].hold`, r.hold, FIELD_LIMITS.systemInfo.toneDigit);
        assertMaxLength(`systemInfo.relays[${i}].release`, r.release, FIELD_LIMITS.systemInfo.toneDigit);
        assertMaxLength(`systemInfo.relays[${i}].hold1Hr`, r.hold1Hr, FIELD_LIMITS.systemInfo.toneDigit);
        assertMaxLength(`systemInfo.relays[${i}].entryCodeFrom`, r.entryCodeFrom, FIELD_LIMITS.systemInfo.entryCodeRange);
        assertMaxLength(`systemInfo.relays[${i}].entryCodeTo`, r.entryCodeTo, FIELD_LIMITS.systemInfo.entryCodeRange);
        if (r.momentary !== undefined) {
          await setInputValue(this.page, `txtSysInfoMomentary_${i}`, r.momentary);
        }
        if (r.hold !== undefined) await setInputValue(this.page, `txtSysInfoHold_${i}`, r.hold);
        if (r.release !== undefined) {
          await setInputValue(this.page, `txtSysInfoRelease_${i}`, r.release);
        }
        if (r.hold1Hr !== undefined) {
          await setInputValue(this.page, `txtSysInfoHold1Hr_${i}`, r.hold1Hr);
        }
        if (r.postal !== undefined) {
          await setCheckboxValue(this.page, `chkSysInfoPostal${i}`, r.postal);
        }
        if (r.rotary !== undefined) {
          await setCheckboxValue(this.page, `chkSysInfoRotary${i}`, r.rotary);
        }
        if (r.entryCodeFrom !== undefined) {
          await setInputValue(this.page, `txtSysInfoEntryCodeFrom${i}`, r.entryCodeFrom);
        }
        if (r.entryCodeTo !== undefined) {
          await setInputValue(this.page, `txtSysInfoEntryCodeTo${i}`, r.entryCodeTo);
        }
      }
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_SysInfo_Save"),
      this.timeoutMs
    );
  }

  async getHoldOpen(entrySystemId: string): Promise<HoldOpenSlot[]> {
    await navigateTree(this.page, "HoldOpen", entrySystemId, this.timeoutMs);
    return this.page.evaluate(() => {
      const slotIds: Array<1 | 2 | 3 | 4 | 5 | 6 | 7 | 999> = [1, 2, 3, 4, 5, 6, 7, 999];
      const val = (id: string) =>
        (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
      const chk = (id: string) =>
        Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);

      const results: HoldOpenSlot[] = [];
      for (const s of slotIds) {
        if (!document.getElementById(`txtHoldOpenBeginTime_${s}`)) continue;
        const relays: Record<number, boolean> = {};
        for (let r = 0; r <= 18; r++) {
          if (document.getElementById(`chkHoldOpen_Relay_${r}_${s}`)) {
            relays[r] = chk(`chkHoldOpen_Relay_${r}_${s}`);
          }
        }
        results.push({
          slot: s,
          beginTime: val(`txtHoldOpenBeginTime_${s}`),
          endTime: val(`txtHoldOpenEndTime_${s}`),
          days: {
            sun: chk(`chkHoldOpen_Sun_${s}`),
            mon: chk(`chkHoldOpen_Mon_${s}`),
            tue: chk(`chkHoldOpen_Tue_${s}`),
            wed: chk(`chkHoldOpen_Wed_${s}`),
            thu: chk(`chkHoldOpen_Thu_${s}`),
            fri: chk(`chkHoldOpen_Fri_${s}`),
            sat: chk(`chkHoldOpen_Sat_${s}`),
          },
          relays,
        });
      }
      return results;
    });
  }

  async updateHoldOpen(entrySystemId: string, slots: HoldOpenSlot[]): Promise<void> {
    await navigateTree(this.page, "HoldOpen", entrySystemId, this.timeoutMs);
    for (const s of slots) {
      const k = s.slot;
      await setInputValue(this.page, `txtHoldOpenBeginTime_${k}`, s.beginTime);
      await setInputValue(this.page, `txtHoldOpenEndTime_${k}`, s.endTime);
      const dayEntries: Array<[keyof DaysOfWeek, string]> = [
        ["sun", "Sun"],
        ["mon", "Mon"],
        ["tue", "Tue"],
        ["wed", "Wed"],
        ["thu", "Thu"],
        ["fri", "Fri"],
        ["sat", "Sat"],
      ];
      for (const [prop, label] of dayEntries) {
        if (await this.page.locator(`#chkHoldOpen_${label}_${k}`).count()) {
          await setCheckboxValue(this.page, `chkHoldOpen_${label}_${k}`, s.days[prop]);
        }
      }
      for (const [relayIdx, enabled] of Object.entries(s.relays)) {
        const id = `chkHoldOpen_Relay_${relayIdx}_${k}`;
        if (await this.page.locator(`#${id}`).count()) {
          await setCheckboxValue(this.page, id, enabled);
        }
      }
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_HoldOpen_Save"),
      this.timeoutMs
    );
  }

  async getAvailableSecurityLevels(entrySystemId: string): Promise<string[]> {
    await navigateTree(this.page, "Security", entrySystemId, this.timeoutMs);
    return this.page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLOptionElement>("#ddlSecurityLevel option")).map(
        (o) => o.value
      )
    );
  }

  private async selectSecurityLevelAndTimeZone(
    entrySystemId: string,
    level: string,
    timeZone: 1 | 2 | 3 | 4
  ): Promise<string> {
    await navigateTree(this.page, "Security", entrySystemId, this.timeoutMs);
    const normalized = String(level).padStart(2, "0");
    const available = await this.page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLOptionElement>("#ddlSecurityLevel option")).map(
        (o) => o.value
      )
    );
    if (!available.includes(normalized)) {
      throw new Error(
        `Security level "${normalized}" is not editable in DK Cloud (available levels: ${available.join(", ")}).`
      );
    }
    const currentLevel = await this.page.locator("#ddlSecurityLevel").inputValue();
    if (currentLevel !== normalized) {
      await waitForAsyncPostBack(
        this.page,
        () => this.page.selectOption("#ddlSecurityLevel", normalized).then(() => {}),
        this.timeoutMs
      );
    }
    await waitForAsyncPostBack(
      this.page,
      () => this.page.click(`#btn_SecurityLevel_TZ_${timeZone}`),
      this.timeoutMs
    );
    return normalized;
  }

  async getSecurityLevel(
    entrySystemId: string,
    level: string,
    timeZone: 1 | 2 | 3 | 4 = 1
  ): Promise<SecurityLevelConfig> {
    const normalized = await this.selectSecurityLevelAndTimeZone(entrySystemId, level, timeZone);

    return this.page.evaluate(
      ({ lvl, tz }: { lvl: string; tz: 1 | 2 | 3 | 4 }) => {
        const val = (id: string) =>
          (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
        const chk = (id: string) =>
          Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);

        const relays: Record<number, boolean> = {};
        for (let r = 0; r <= 18; r++) {
          relays[r] = chk(`chkSecurityLevelRelay_${r}`);
        }
        const floors: Record<number, { label: string; enabled: boolean }> = {};
        for (let f = 1; f <= 64; f++) {
          const pad = String(f).padStart(2, "0");
          if (!document.getElementById(`txtSecurityLevelFloor_${pad}`)) continue;
          floors[f] = {
            label: val(`txtSecurityLevelFloor_${pad}`),
            enabled: chk(`chkSecurityLevelFloor_${pad}`),
          };
        }
        const tzLabel =
          (document.getElementById(`btn_SecurityLevel_TZ_${tz}`) as HTMLInputElement | null)
            ?.value ?? `TZ${tz}`;
        return {
          level: lvl,
          timeZone: tz,
          timeZoneLabel: tzLabel,
          isHolidayMode: tz === 4 && tzLabel.toUpperCase() === "HOL",
          description: val("txtSecurityLevelDescription"),
          beginTime: val("txtSecurityLevelBeginTime"),
          endTime: val("txtSecurityLevelEndTime"),
          days: {
            sun: chk("chkSecurityLevelTime_Sun"),
            mon: chk("chkSecurityLevelTime_Mon"),
            tue: chk("chkSecurityLevelTime_Tue"),
            wed: chk("chkSecurityLevelTime_Wed"),
            thu: chk("chkSecurityLevelTime_Thu"),
            fri: chk("chkSecurityLevelTime_Fri"),
            sat: chk("chkSecurityLevelTime_Sat"),
          },
          relays,
          floors,
        };
      },
      { lvl: normalized, tz: timeZone }
    );
  }

  async updateSecurityLevel(entrySystemId: string, config: SecurityLevelConfig): Promise<void> {
    assertMaxLength("securityLevel.description", config.description, FIELD_LIMITS.securityLevel.description);
    for (const [f, info] of Object.entries(config.floors)) {
      assertMaxLength(`securityLevel.floors[${f}].label`, info.label, FIELD_LIMITS.securityLevel.floorLabel);
    }
    await this.selectSecurityLevelAndTimeZone(entrySystemId, config.level, config.timeZone);

    await setInputValue(this.page, "txtSecurityLevelDescription", config.description);
    await setInputValue(this.page, "txtSecurityLevelBeginTime", config.beginTime);
    await setInputValue(this.page, "txtSecurityLevelEndTime", config.endTime);

    const days: Array<[keyof DaysOfWeek, string]> = [
      ["sun", "Sun"],
      ["mon", "Mon"],
      ["tue", "Tue"],
      ["wed", "Wed"],
      ["thu", "Thu"],
      ["fri", "Fri"],
      ["sat", "Sat"],
    ];
    for (const [prop, label] of days) {
      await setCheckboxValue(this.page, `chkSecurityLevelTime_${label}`, config.days[prop]);
    }
    for (const [r, enabled] of Object.entries(config.relays)) {
      await setCheckboxValue(this.page, `chkSecurityLevelRelay_${r}`, enabled);
    }
    for (const [f, info] of Object.entries(config.floors)) {
      const pad = String(f).padStart(2, "0");
      await setInputValue(this.page, `txtSecurityLevelFloor_${pad}`, info.label);
      await setCheckboxValue(this.page, `chkSecurityLevelFloor_${pad}`, info.enabled);
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_SecurityLevel_Save"),
      this.timeoutMs
    );
  }

  async getAntiPassBack(entrySystemId: string): Promise<AntiPassBackConfig> {
    await navigateTree(this.page, "AntiPass", entrySystemId, this.timeoutMs);
    return this.page.evaluate(() => {
      const val = (id: string) =>
        (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value ?? "";
      const chk = (id: string) =>
        Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);

      const relaysIn: Record<number, boolean> = {};
      const relaysOut: Record<number, boolean> = {};
      for (let r = 0; r <= 18; r++) {
        relaysIn[r] = chk(`chkAntiPassRelayIN_${r}`);
        relaysOut[r] = chk(`chkAntiPassRelayOUT_${r}`);
      }

      return {
        modeValueId: val("ddlTrueAntiPassBack"),
        recordFacilityCounterEveryValueId: val("ddlRecordFacilityCounterEvery"),
        relaysIn,
        relaysOut,
        resyncAllDevices: chk("chkResyncAllDevices"),
        enableResyncList: chk("chkEnableResyncList"),
        resyncList: [
          val("txtResyncList_1"),
          val("txtResyncList_2"),
          val("txtResyncList_3"),
          val("txtResyncList_4"),
          val("txtResyncList_5"),
        ] as [string, string, string, string, string],
        resetFacilityCounter: chk("chkResetFacilityCounter"),
        facilityCounter: val("txtFacilityCounter"),
        enableScheduledResyncAll: chk("chkEnableScheduledResyncAll"),
        scheduledResyncDays: {
          sun: chk("chkEnableScheduledResync_Sun"),
          mon: chk("chkEnableScheduledResync_Mon"),
          tue: chk("chkEnableScheduledResync_Tue"),
          wed: chk("chkEnableScheduledResync_Wed"),
          thu: chk("chkEnableScheduledResync_Thu"),
          fri: chk("chkEnableScheduledResync_Fri"),
          sat: chk("chkEnableScheduledResync_Sat"),
        },
        scheduledResyncTime: val("txtEnableScheduledResyncTime"),
      };
    });
  }

  async updateAntiPassBack(
    entrySystemId: string,
    patch: Partial<AntiPassBackConfig>
  ): Promise<void> {
    await navigateTree(this.page, "AntiPass", entrySystemId, this.timeoutMs);

    if (patch.modeValueId !== undefined) {
      await setInputValue(this.page, "ddlTrueAntiPassBack", patch.modeValueId);
    }
    if (patch.recordFacilityCounterEveryValueId !== undefined) {
      await setInputValue(
        this.page,
        "ddlRecordFacilityCounterEvery",
        patch.recordFacilityCounterEveryValueId
      );
    }
    if (patch.relaysIn) {
      for (const [r, v] of Object.entries(patch.relaysIn)) {
        await setCheckboxValue(this.page, `chkAntiPassRelayIN_${r}`, v);
      }
    }
    if (patch.relaysOut) {
      for (const [r, v] of Object.entries(patch.relaysOut)) {
        await setCheckboxValue(this.page, `chkAntiPassRelayOUT_${r}`, v);
      }
    }
    if (patch.resyncAllDevices !== undefined) {
      await setCheckboxValue(this.page, "chkResyncAllDevices", patch.resyncAllDevices);
      if (patch.resyncAllDevices) {
        await setCheckboxValue(this.page, "chkEnableResyncList", false);
      }
    }
    if (patch.enableResyncList !== undefined) {
      await setCheckboxValue(this.page, "chkEnableResyncList", patch.enableResyncList);
      if (patch.enableResyncList) {
        await setCheckboxValue(this.page, "chkResyncAllDevices", false);
      }
    }
    if (patch.resyncList) {
      for (let i = 0; i < 5; i++) {
        const resyncVal = patch.resyncList[i] ?? "";
        assertMaxLength(`antiPassBack.resyncList[${i}]`, resyncVal, FIELD_LIMITS.antiPassBack.resyncDevice);
        await this.page.evaluate((idx: number) => {
          const el = document.getElementById(`txtResyncList_${idx}`) as HTMLInputElement | null;
          if (el) el.readOnly = false;
        }, i + 1);
        await setInputValue(this.page, `txtResyncList_${i + 1}`, resyncVal);
      }
    }
    if (patch.resetFacilityCounter !== undefined) {
      await setCheckboxValue(this.page, "chkResetFacilityCounter", patch.resetFacilityCounter);
    }
    if (patch.facilityCounter !== undefined) {
      assertMaxLength("antiPassBack.facilityCounter", patch.facilityCounter, FIELD_LIMITS.antiPassBack.facilityCounter);
      await this.page.evaluate(() => {
        const el = document.getElementById("txtFacilityCounter") as HTMLInputElement | null;
        if (el) el.readOnly = false;
      });
      await setInputValue(this.page, "txtFacilityCounter", patch.facilityCounter);
    }
    if (patch.enableScheduledResyncAll !== undefined) {
      await setCheckboxValue(
        this.page,
        "chkEnableScheduledResyncAll",
        patch.enableScheduledResyncAll
      );
    }
    if (patch.scheduledResyncDays) {
      const days: Array<[keyof DaysOfWeek, string]> = [
        ["sun", "Sun"],
        ["mon", "Mon"],
        ["tue", "Tue"],
        ["wed", "Wed"],
        ["thu", "Thu"],
        ["fri", "Fri"],
        ["sat", "Sat"],
      ];
      for (const [prop, label] of days) {
        await setCheckboxValue(
          this.page,
          `chkEnableScheduledResync_${label}`,
          patch.scheduledResyncDays[prop]
        );
      }
    }
    if (patch.scheduledResyncTime !== undefined) {
      await setInputValue(this.page, "txtEnableScheduledResyncTime", patch.scheduledResyncTime);
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_AntiPassBack_Save"),
      this.timeoutMs
    );
  }

  // ===========================================================================
  // TRANSACTIONS & RECEIVE TRANSACTIONS
  // ===========================================================================

  async getTransactions(
    entrySystemId: string,
    options: { type?: "regular" | "gate"; allPages?: boolean } = {}
  ): Promise<TransactionRecord[]> {
    await navigateTree(this.page, "Transactions", entrySystemId, this.timeoutMs);

    if (options.type === "gate") {
      const gateBtn = this.page.locator("#btn_Transactions_Gate");
      if ((await gateBtn.count()) > 0 && !(await gateBtn.isDisabled())) {
        await waitForAsyncPostBack(this.page, () => gateBtn.click(), this.timeoutMs);
      }
    } else {
      const regBtn = this.page.locator("#btn_Transactions_Regular");
      if ((await regBtn.count()) > 0 && !(await regBtn.isDisabled())) {
        await waitForAsyncPostBack(this.page, () => regBtn.click(), this.timeoutMs);
      }
    }

    const gridId = await this.page.evaluate(() => {
      const comps = window.Sys?.Application?.getComponents() ?? [];
      const found = comps.find((c) => c.get_id().toLowerCase().includes("transaction"));
      return found?.get_id() ?? "grdTransactions";
    });

    const rows = await readWebDataGrid(this.page, gridId, {
      allPages: options.allPages ?? true,
      timeoutMs: this.timeoutMs,
    });
    return rows.map((r) => ({
      seq: String(r.SEQ ?? ""),
      entrySystemName: String(r.EntrySystemName ?? ""),
      tranDate: String(r.TranDate ?? ""),
      tranTime: String(r.TranTime ?? ""),
      event: String(r.Event ?? ""),
      device: String(r.Device ?? ""),
      name: String(r.Name ?? ""),
      access: String(r.Access ?? ""),
      relay: String(r.Relay ?? ""),
      apb: String(r.APB ?? ""),
    }));
  }

  async exportTransactions(entrySystemId: string): Promise<Buffer> {
    await navigateTree(this.page, "Transactions", entrySystemId, this.timeoutMs);
    const res = await this.context.request.get(`${this.baseUrl}/TransactionExport.aspx`, {
      timeout: this.timeoutMs,
    });
    if (!res.ok()) {
      throw new Error(`TransactionExport.aspx returned HTTP ${res.status()}`);
    }
    return Buffer.from(await res.body());
  }

  /**
   * Triggers the "Rcv Tran" (Receive Transactions Now) action for one or more entry systems.
   */
  async receiveTransactions(
    entrySystemIds: string | string[]
  ): Promise<ReceiveTransactionsResult> {
    const ids = toStringArray(entrySystemIds);
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("ReceiveTransactions.aspx", { tz: session.timezone });

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (await popup.locator("#btnClear").count()) {
          await waitForAsyncPostBack(popup, () => popup.click("#btnClear"), this.timeoutMs).catch(
            () => {}
          );
        }

        for (const id of ids) {
          await setGridCheckboxCell(popup, "grdReceiveTransactions", id, "ReceiveNow", true, {
            commit: true,
            timeoutMs: this.timeoutMs,
          });
        }

        await waitForAsyncPostBack(popup, () => popup.click("#btnOK"), this.timeoutMs);

        const message =
          (await popup.locator("#lblMsg").textContent().catch(() => ""))?.trim() ?? "";
        return { entrySystemIds: ids, message };
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // SEND DATA (Snd Data / Send All Data)
  // ===========================================================================

  /**
   * Triggers "Send Data Now" (`sendall=n`) or "Send All Data / Set the Clock" (`sendall=y`)
   * via SendData.aspx for one or more entry systems.
   */
  async sendData(
    entrySystemIds: string | string[],
    options: SendDataOptions = {}
  ): Promise<SendDataResult> {
    const ids = toStringArray(entrySystemIds);
    const sendAll = Boolean(options.sendAll);
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("SendData.aspx", {
      sendall: sendAll ? "y" : "n",
      tz: session.timezone,
    });

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (await popup.locator("#btnClear").count()) {
          await waitForAsyncPostBack(popup, () => popup.click("#btnClear"), this.timeoutMs).catch(
            () => {}
          );
        }

        if (options.rememberSelections !== undefined) {
          await waitForAsyncPostBack(
            popup,
            () => setCheckboxValue(popup, "chkRememberSelections", options.rememberSelections!),
            this.timeoutMs
          ).catch(() => {});
        }

        for (const id of ids) {
          await setGridCheckboxCell(popup, "grdSendData", id, "SendNow", true, {
            commit: true,
            timeoutMs: this.timeoutMs,
          });
        }

        await waitForAsyncPostBack(popup, () => popup.click("#btnOK"), this.timeoutMs);

        const info = await popup.evaluate(() => ({
          message: document.getElementById("lblMsg")?.textContent?.trim() ?? "",
          sessionId:
            (document.getElementById("hdnDataCommSessionID") as HTMLInputElement | null)?.value ??
            "",
        }));

        return {
          entrySystemIds: ids,
          sendAll,
          message: info.message,
          dataCommSessionId: info.sessionId,
        };
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // SCHEDULED TRANSFERS
  // ===========================================================================

  async getScheduledTransfers(): Promise<ScheduledTransfersData> {
    await navigateTree(this.page, "ScheduledTransfers", undefined, this.timeoutMs);
    const rows = await readWebDataGrid(this.page, "grdDataTransferSched", {
      allPages: true,
      timeoutMs: this.timeoutMs,
    });
    const systems: ScheduledTransferSystem[] = rows.map((r) => ({
      entrySystemId: String(r.EntrySystemID ?? ""),
      enabled: Boolean(r.Enabled),
      name: String(r.Name ?? ""),
      schedA: Boolean(r.Sched_A),
      schedB: Boolean(r.Sched_B),
      schedC: Boolean(r.Sched_C),
      schedD: Boolean(r.Sched_D),
      lastActivity: r.LastActivity ? String(r.LastActivity) : null,
      modifiedSince: String(r.ModifiedSince ?? ""),
      lastReceived: r.LastReceived ? String(r.LastReceived) : null,
    }));

    const slots = await this.page.evaluate(() => {
      const chk = (id: string) =>
        Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);
      const val = (id: string) =>
        (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
      return (["A", "B", "C", "D"] as const).map((s) => ({
        slot: s,
        days: {
          sun: chk(`chkDataTransferSched_${s}_Sun`),
          mon: chk(`chkDataTransferSched_${s}_Mon`),
          tue: chk(`chkDataTransferSched_${s}_Tue`),
          wed: chk(`chkDataTransferSched_${s}_Wed`),
          thu: chk(`chkDataTransferSched_${s}_Thu`),
          fri: chk(`chkDataTransferSched_${s}_Fri`),
          sat: chk(`chkDataTransferSched_${s}_Sat`),
        },
        sendData: chk(`chkDataTransferSched_${s}_SndDta`),
        receiveTransactions: chk(`chkDataTransferSched_${s}_RcvTran`),
        repeat: chk(`chkDataTransferSched_${s}_Repeat`),
        time: val(`txtDataTransferSched_${s}_Time`),
      }));
    });

    return { systems, slots };
  }

  async updateScheduledTransfers(update: {
    systems?: Array<{
      entrySystemId: string;
      enabled?: boolean;
      schedA?: boolean;
      schedB?: boolean;
      schedC?: boolean;
      schedD?: boolean;
    }>;
    slots?: ScheduledTransferSlot[];
  }): Promise<void> {
    await navigateTree(this.page, "ScheduledTransfers", undefined, this.timeoutMs);

    if (update.systems) {
      for (const sys of update.systems) {
        const pairs: Array<[string, boolean | undefined]> = [
          ["Enabled", sys.enabled],
          ["Sched_A", sys.schedA],
          ["Sched_B", sys.schedB],
          ["Sched_C", sys.schedC],
          ["Sched_D", sys.schedD],
        ];
        for (const [col, val] of pairs) {
          if (val !== undefined) {
            await setGridCheckboxCell(
              this.page,
              "grdDataTransferSched",
              sys.entrySystemId,
              col,
              val,
              { commit: false, timeoutMs: this.timeoutMs }
            );
          }
        }
      }
      await waitForAsyncPostBack(
        this.page,
        async () => {
          await this.page.evaluate(() => {
            window.$find?.("grdDataTransferSched")?.get_behaviors()?.get_editingCore?.()?.commit();
          });
        },
        this.timeoutMs
      ).catch(() => {});
    }

    if (update.slots) {
      for (const s of update.slots) {
        const k = s.slot;
        const days: Array<[keyof DaysOfWeek, string]> = [
          ["sun", "Sun"],
          ["mon", "Mon"],
          ["tue", "Tue"],
          ["wed", "Wed"],
          ["thu", "Thu"],
          ["fri", "Fri"],
          ["sat", "Sat"],
        ];
        for (const [prop, label] of days) {
          await setCheckboxValue(this.page, `chkDataTransferSched_${k}_${label}`, s.days[prop]);
        }
        await setCheckboxValue(this.page, `chkDataTransferSched_${k}_SndDta`, s.sendData);
        await setCheckboxValue(
          this.page,
          `chkDataTransferSched_${k}_RcvTran`,
          s.receiveTransactions
        );
        await setCheckboxValue(this.page, `chkDataTransferSched_${k}_Repeat`, s.repeat);
        const timeId = `txtDataTransferSched_${k}_Time`;
        const currentTime = await this.page.locator(`#${timeId}`).inputValue();
        if (s.time !== currentTime) {
          await setInputValue(this.page, timeId, s.time);
        }
      }
    }

    await waitForAsyncPostBack(
      this.page,
      () => this.page.click("#btn_SchedTrans_Save"),
      this.timeoutMs
    );
  }

  // ===========================================================================
  // RELAYS & LIVE RELAY CONTROL
  // ===========================================================================

  async getRelaysConfig(entrySystemId: string): Promise<RelaysPageConfig> {
    const url = await this.buildPopupUrl("Relays.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const t1 = document.getElementById("chkAddlRelaysTracker_1") as HTMLInputElement | null;
          const t2 = document.getElementById("chkAddlRelaysTracker_2") as HTMLInputElement | null;
          const relays: RelayConfig[] = [];
          for (let i = 0; i <= 18; i++) {
            const descEl = document.getElementById(
              `txtRelayDescription_${i}`
            ) as HTMLInputElement | null;
            if (!descEl) continue;
            relays.push({
              index: i,
              header:
                (document.getElementById(`txtRelay_${i}_Hdr`) as HTMLInputElement | null)?.value ??
                String(i),
              holdOpen: Boolean(
                (document.getElementById(`chkRelayHoldOpen_${i}`) as HTMLInputElement | null)
                  ?.checked
              ),
              description: descEl.value,
              time:
                (document.getElementById(`txtRelayTime_${i}`) as HTMLInputElement | null)?.value ??
                "",
            });
          }
          return {
            relays,
            tracker1Available: Boolean(t1),
            tracker1Enabled: Boolean(t1?.checked),
            tracker2Available: Boolean(t2),
            tracker2Enabled: Boolean(t2?.checked),
          };
        }),
      this.timeoutMs
    );
  }

  async getRelays(entrySystemId: string): Promise<RelayConfig[]> {
    const cfg = await this.getRelaysConfig(entrySystemId);
    return cfg.relays;
  }

  async updateRelays(
    entrySystemId: string,
    relays: Array<Partial<RelayConfig> & { index: number }>,
    options: UpdateRelaysOptions = {}
  ): Promise<void> {
    for (const r of relays) {
      assertMaxLength(`relay[${r.index}].description`, r.description, FIELD_LIMITS.relay.description);
      assertMaxLength(`relay[${r.index}].time`, r.time, FIELD_LIMITS.relay.timeDigits);
    }
    const url = await this.buildPopupUrl("Relays.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        // Enable tracker boards before editing expansion relays so their inputs exist
        if (options.tracker1Enabled === true) {
          const t1 = popup.locator("#chkAddlRelaysTracker_1");
          if ((await t1.count()) > 0 && !(await t1.isChecked())) {
            await waitForAsyncPostBack(popup, () => t1.click(), this.timeoutMs);
          }
        }
        if (options.tracker2Enabled === true) {
          const t2 = popup.locator("#chkAddlRelaysTracker_2");
          if ((await t2.count()) > 0 && !(await t2.isChecked())) {
            await waitForAsyncPostBack(popup, () => t2.click(), this.timeoutMs);
          }
        }
        for (const r of relays) {
          if (r.holdOpen !== undefined && (await popup.locator(`#chkRelayHoldOpen_${r.index}`).count()) > 0) {
            await setCheckboxValue(popup, `chkRelayHoldOpen_${r.index}`, r.holdOpen);
          }
          if (r.description !== undefined && (await popup.locator(`#txtRelayDescription_${r.index}`).count()) > 0) {
            await setInputValue(popup, `txtRelayDescription_${r.index}`, r.description);
          }
          if (r.time !== undefined && (await popup.locator(`#txtRelayTime_${r.index}`).count()) > 0) {
            await setInputValue(popup, `txtRelayTime_${r.index}`, r.time);
          }
        }
        // Disable tracker boards after edits
        if (options.tracker1Enabled === false) {
          const t1 = popup.locator("#chkAddlRelaysTracker_1");
          if ((await t1.count()) > 0 && (await t1.isChecked())) {
            await waitForAsyncPostBack(popup, () => t1.click(), this.timeoutMs);
          }
        }
        if (options.tracker2Enabled === false) {
          const t2 = popup.locator("#chkAddlRelaysTracker_2");
          if ((await t2.count()) > 0 && (await t2.isChecked())) {
            await waitForAsyncPostBack(popup, () => t2.click(), this.timeoutMs);
          }
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  private async getRelayControlUrl(entrySystemId: string, entrySystem?: EntrySystem): Promise<string> {
    const sys = entrySystem ?? (await this.getEntrySystems()).find((s) => s.id === entrySystemId);
    if (!sys) throw new Error(`Entry system ${entrySystemId} not found`);
    const session = await this.getSessionContext();
    return this.buildPopupUrl("RelayControl.aspx", {
      id: sys.id,
      mc: sys.masterCode,
      tz: session.timezone,
      pn: sys.systemPhone,
    });
  }

  private async readRelayControlState(popup: Page): Promise<RelayControlState> {
    return popup.evaluate(() => {
      const actives = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[id^="chkActive_"]')
      );
      const relays = actives.map((a) => {
        const parts = a.id.split("_");
        const relayCode = parts[1] ?? "";
        const inactive = document.getElementById(
          a.id.replace("chkActive_", "chkInactive_")
        ) as HTMLInputElement | null;
        const rowText = a.closest("tr")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
        return {
          relayCode,
          description: rowText.replace(new RegExp(`^${relayCode}\\s*`), "").trim(),
          active: a.checked,
          inactive: Boolean(inactive?.checked),
        };
      });
      return {
        relays,
        autoRefresh: Boolean(
          (document.getElementById("chkAutoRefresh") as HTMLInputElement | null)?.checked
        ),
        message: document.getElementById("lblMsg")?.textContent?.trim() || undefined,
      };
    });
  }

  async getRelayControl(entrySystemId: string, entrySystem?: EntrySystem): Promise<RelayControlState> {
    const url = await this.getRelayControlUrl(entrySystemId, entrySystem);
    return withPopupPage(this.context, url, (popup) => this.readRelayControlState(popup), this.timeoutMs);
  }

  async checkRelays(entrySystemId: string): Promise<RelayControlState> {
    const url = await this.getRelayControlUrl(entrySystemId);
    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        await waitForAsyncPostBack(popup, () => popup.click("#btnCheck"), this.timeoutMs);
        return this.readRelayControlState(popup);
      },
      this.timeoutMs
    );
  }

  async setRelayControl(
    entrySystemId: string,
    commands: Array<{ relayCode: string; active: boolean }>
  ): Promise<RelayControlState> {
    const url = await this.getRelayControlUrl(entrySystemId);
    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        for (const cmd of commands) {
          const code = cmd.relayCode.padStart(2, "0");
          const ok = await popup.evaluate(
            ({ c, act }: { c: string; act: boolean }) => {
              const activeEl = document.querySelector<HTMLInputElement>(
                `input[id^="chkActive_${c}_"]`
              );
              const inactiveEl = document.querySelector<HTMLInputElement>(
                `input[id^="chkInactive_${c}_"]`
              );
              if (!activeEl || !inactiveEl) return false;
              activeEl.checked = act;
              inactiveEl.checked = !act;
              return true;
            },
            { c: code, act: cmd.active }
          );
          if (!ok) throw new Error(`Relay code "${code}" not found on RelayControl.aspx`);
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnApply"), this.timeoutMs);
        return this.readRelayControlState(popup);
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // OTHER SYSTEM CONFIGURATION POPUPS
  // ===========================================================================

  async getDeviceAssociations(entrySystemId: string): Promise<DeviceAssociationEntry[]> {
    const url = await this.buildPopupUrl("DeviceAssociation.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const entries: DeviceAssociationEntry[] = [];
          for (let i = 0; i < 20; i++) {
            const dev = document.getElementById(`txtDevice_${i}`) as HTMLInputElement | null;
            if (!dev) break;
            entries.push({
              index: i,
              device: dev.value,
              from:
                (document.getElementById(`txtFrom_${i}`) as HTMLInputElement | null)?.value ?? "",
              to: (document.getElementById(`txtTo_${i}`) as HTMLInputElement | null)?.value ?? "",
            });
          }
          return entries;
        }),
      this.timeoutMs
    );
  }

  async updateDeviceAssociations(
    entrySystemId: string,
    entries: DeviceAssociationEntry[]
  ): Promise<void> {
    for (const e of entries) {
      assertMaxLength(`deviceAssociation[${e.index}].device`, e.device, FIELD_LIMITS.deviceAssociation.device);
      assertMaxLength(`deviceAssociation[${e.index}].from`, e.from, FIELD_LIMITS.deviceAssociation.range);
      assertMaxLength(`deviceAssociation[${e.index}].to`, e.to, FIELD_LIMITS.deviceAssociation.range);
    }
    const url = await this.buildPopupUrl("DeviceAssociation.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        for (const e of entries) {
          await setInputValue(popup, `txtDevice_${e.index}`, e.device);
          await setInputValue(popup, `txtFrom_${e.index}`, e.from);
          await setInputValue(popup, `txtTo_${e.index}`, e.to);
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async getFacilityCodes(entrySystemId: string): Promise<FacilityCodesConfig> {
    const url = await this.buildPopupUrl("FacilityCodes.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const enabled = Boolean(
            (document.getElementById("chkEnableFacilityCode") as HTMLInputElement | null)?.checked
          );
          const codes: Array<{ index: number; value: string }> = [];
          for (let i = 1; i <= 10; i++) {
            const el = document.getElementById(`txtFC_${i}`) as HTMLInputElement | null;
            if (el) codes.push({ index: i, value: el.value });
          }
          return { enabled, codes };
        }),
      this.timeoutMs
    );
  }

  async updateFacilityCodes(
    entrySystemId: string,
    config: Partial<FacilityCodesConfig>
  ): Promise<void> {
    if (config.codes) {
      for (const c of config.codes) {
        assertMaxLength(`facilityCode[${c.index}]`, c.value.trim(), FIELD_LIMITS.facilityCode.codeDigits);
      }
    }
    const url = await this.buildPopupUrl("FacilityCodes.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (config.enabled !== undefined) {
          const isChecked = await popup.locator("#chkEnableFacilityCode").isChecked();
          if (isChecked !== config.enabled) {
            // chkEnableFacilityCode uses AutoPostBack to toggle readonly on txtFC_1..10
            await waitForAsyncPostBack(
              popup,
              () => popup.click("#chkEnableFacilityCode"),
              this.timeoutMs
            );
          }
        }
        if (config.codes) {
          for (const c of config.codes) {
            const padded = c.value.trim() ? c.value.trim().padStart(3, "0") : "";
            await setInputValue(popup, `txtFC_${c.index}`, padded);
          }
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async getHolidaySchedule(entrySystemId: string): Promise<HolidayScheduleConfig> {
    const url = await this.buildPopupUrl("HolidaySchedule.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const holidaysForSecurityLevels = Boolean(
            (document.getElementById("chkHolidaysForSecurityLevels") as HTMLInputElement | null)
              ?.checked
          );
          const holidays: HolidayEntry[] = [];
          for (let i = 1; i <= 40; i++) {
            const nameEl = document.getElementById(`txtHoliday_${i}`) as HTMLInputElement | null;
            if (!nameEl) break;
            holidays.push({
              seq: i,
              name: nameEl.value,
              month:
                (document.getElementById(`ddlMonth_${i}`) as HTMLSelectElement | null)?.value ?? "",
              day:
                (document.getElementById(`ddlDay_${i}`) as HTMLSelectElement | null)?.value ?? "",
            });
          }
          return { holidaysForSecurityLevels, holidays };
        }),
      this.timeoutMs
    );
  }

  async updateHolidaySchedule(
    entrySystemId: string,
    update: HolidayEntry[] | Partial<HolidayScheduleConfig>
  ): Promise<void> {
    const holidays = Array.isArray(update) ? update : (update.holidays ?? []);
    const holidaysForSecurityLevels = Array.isArray(update)
      ? undefined
      : update.holidaysForSecurityLevels;

    for (const h of holidays) {
      assertMaxLength(`holiday[${h.seq}].name`, h.name, FIELD_LIMITS.holiday.name);
    }
    const url = await this.buildPopupUrl("HolidaySchedule.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (holidaysForSecurityLevels !== undefined) {
          const current = await popup.locator("#chkHolidaysForSecurityLevels").isChecked();
          if (current !== holidaysForSecurityLevels) {
            await waitForAsyncPostBack(
              popup,
              () => popup.click("#chkHolidaysForSecurityLevels"),
              this.timeoutMs
            );
          }
        }
        for (const h of holidays) {
          const monthVal = h.month.trim() ? h.month.trim().padStart(2, "0") : "";
          const dayVal = h.day.trim() ? h.day.trim().padStart(2, "0") : "";
          await setInputValue(popup, `txtHoliday_${h.seq}`, h.name);
          await popup.evaluate(
            ({ seq, mm, dd }: { seq: number; mm: string; dd: string }) => {
              const monthEl = document.getElementById(`ddlMonth_${seq}`) as HTMLSelectElement | null;
              const dayEl = document.getElementById(`ddlDay_${seq}`) as HTMLSelectElement | null;
              if (!monthEl || !dayEl) return;
              monthEl.value = mm;
              const pm = (window as unknown as { processMonth?: (el: HTMLSelectElement) => void })
                .processMonth;
              if (pm) pm(monthEl);
              monthEl.dispatchEvent(new Event("change", { bubbles: true }));
              if (mm && dd) {
                dayEl.value = dd;
                dayEl.dispatchEvent(new Event("change", { bubbles: true }));
              }
            },
            { seq: h.seq, mm: monthVal, dd: dayVal }
          );
        }
        // Guard setSecurityLevelHdr() when popup has no window.opener
        await popup.evaluate(() => {
          const w = window as unknown as { setSecurityLevelHdr?: () => void };
          const orig = w.setSecurityLevelHdr;
          w.setSecurityLevelHdr = () => {
            try {
              if (window.opener && orig) orig();
            } catch {
              // ignore when opened directly without opener
            }
          };
        });
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async getSystemMessage(entrySystemId: string): Promise<SystemMessageConfig> {
    const url = await this.buildPopupUrl("SysMsg.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const rbl1 = document.getElementById("rblLines_1") as HTMLInputElement | null;
          return {
            mode: rbl1?.checked ? "8 Line" : "Single Line",
            singleLineMessage:
              (document.getElementById("txtSingleLineMessage") as HTMLInputElement | null)?.value ??
              "",
            singleLineInstructions:
              (document.getElementById("txtSingleLineInstructions") as HTMLInputElement | null)
                ?.value ?? "",
          };
        }),
      this.timeoutMs
    );
  }

  async updateSystemMessage(
    entrySystemId: string,
    config: Partial<SystemMessageConfig>
  ): Promise<void> {
    assertMaxLength(
      "systemMessage.singleLineMessage",
      config.singleLineMessage,
      FIELD_LIMITS.systemMessage.singleLineMessage
    );
    assertMaxLength(
      "systemMessage.singleLineInstructions",
      config.singleLineInstructions,
      FIELD_LIMITS.systemMessage.singleLineInstructions
    );
    const url = await this.buildPopupUrl("SysMsg.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (config.mode === "Single Line" && !(await popup.locator("#rblLines_0").isChecked())) {
          await waitForAsyncPostBack(popup, () => popup.click("#rblLines_0"), this.timeoutMs);
        } else if (config.mode === "8 Line" && !(await popup.locator("#rblLines_1").isChecked())) {
          await waitForAsyncPostBack(popup, () => popup.click("#rblLines_1"), this.timeoutMs);
        }
        if (config.singleLineMessage !== undefined) {
          await setInputValue(popup, "txtSingleLineMessage", config.singleLineMessage);
        }
        if (config.singleLineInstructions !== undefined) {
          await setInputValue(popup, "txtSingleLineInstructions", config.singleLineInstructions);
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async getRelayElevator(entrySystemId: string): Promise<RelayElevatorMatrix> {
    const url = await this.buildPopupUrl("RelayElevator.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const matrix: Record<number, Record<number, boolean>> = {};
          const boxes = Array.from(
            document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][id^="chk_"]')
          );
          for (const b of boxes) {
            const m = b.id.match(/^chk_(\d+)_(\d+)$/);
            if (!m) continue;
            const relay = Number(m[1]);
            const elev = Number(m[2]);
            if (!matrix[relay]) matrix[relay] = {};
            matrix[relay][elev] = b.checked;
          }
          return { matrix };
        }),
      this.timeoutMs
    );
  }

  async updateRelayElevator(entrySystemId: string, data: RelayElevatorMatrix): Promise<void> {
    const url = await this.buildPopupUrl("RelayElevator.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        for (const [relay, elevs] of Object.entries(data.matrix)) {
          for (const [elev, checked] of Object.entries(elevs)) {
            await setCheckboxValue(popup, `chk_${relay}_${elev}`, checked);
          }
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async getElevatorReferences(entrySystemId: string): Promise<ElevatorReferenceEntry[]> {
    const url = await this.buildPopupUrl("ElevatorReference.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const refs: ElevatorReferenceEntry[] = [];
          for (let i = 1; i <= 16; i++) {
            const txt = document.getElementById(`txt_${i}`) as HTMLInputElement | null;
            if (!txt) break;
            const elevators: Record<number, boolean> = {};
            for (let e = 1; e <= 8; e++) {
              const chk = document.getElementById(`chk_${i}_${e}`) as HTMLInputElement | null;
              if (chk) elevators[e] = chk.checked;
            }
            refs.push({ index: i, text: txt.value, elevators });
          }
          return refs;
        }),
      this.timeoutMs
    );
  }

  async updateElevatorReferences(
    entrySystemId: string,
    refs: ElevatorReferenceEntry[]
  ): Promise<void> {
    const url = await this.buildPopupUrl("ElevatorReference.aspx", { id: entrySystemId });
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        for (const ref of refs) {
          await setInputValue(popup, `txt_${ref.index}`, ref.text);
          for (const [e, checked] of Object.entries(ref.elevators)) {
            await setCheckboxValue(popup, `chk_${ref.index}_${e}`, checked);
          }
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // LOGS, STATS, MESSAGES, PREFERENCES & ADMIN ACTIONS
  // ===========================================================================

  async getStatistics(entrySystemId: string): Promise<EntrySystemStats> {
    const url = await this.buildPopupUrl("EntrySystemStatistics.aspx", { id: entrySystemId });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const num = (id: string) =>
            Number((document.getElementById(id) as HTMLInputElement | null)?.value ?? 0);
          return {
            residents: num("txtResidents"),
            vendors: num("txtVendors"),
            entryCodes: num("txtEntryCodes"),
            directoryCodes: num("txtDirectoryCodes"),
            assignedDevices: num("txtAssignedDevices"),
            massEnabled: num("txtMassEnabled"),
            areaCodes: num("txtAreaCodes"),
          };
        }),
      this.timeoutMs
    );
  }

  async getSessionLog(
    entrySystemId: string,
    options: { allPages?: boolean } = {}
  ): Promise<SessionLogEntry[]> {
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("SessionLog.aspx", {
      id: entrySystemId,
      tz: session.timezone,
    });
    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        const rows = await readWebDataGrid(popup, "grdSessionLog", {
          allPages: options.allPages ?? false,
          timeoutMs: this.timeoutMs,
        });
        return rows.map((r) => ({
          date: String(r.Date ?? r.LogDate ?? r.SessionDate ?? Object.values(r)[0] ?? ""),
          time: String(r.Time ?? r.LogTime ?? r.SessionTime ?? Object.values(r)[1] ?? ""),
          session: String(r.Session ?? r.SessionID ?? Object.values(r)[2] ?? ""),
          event: String(r.Event ?? Object.values(r)[3] ?? ""),
          status: String(r.Status ?? Object.values(r)[4] ?? ""),
          log: String(r.Log ?? r.LogMessage ?? Object.values(r)[5] ?? ""),
        }));
      },
      this.timeoutMs
    );
  }

  /**
   * Polls SessionLog.aspx until no hardware communication session is active
   * (In Progress / Starting / % complete / Pending / Queued).
   */
  async waitForIdle(
    entrySystemId: string,
    options: WaitForIdleOptions = {}
  ): Promise<SessionLogEntry[]> {
    const pollIntervalMs = options.pollIntervalMs ?? 3000;
    const timeoutMs = options.timeoutMs ?? 120000;
    const deadline = Date.now() + timeoutMs;

    const isActive = (entry: SessionLogEntry) =>
      /in progress|starting|%|pending|queued|sending|receiving|connecting/i.test(entry.log) &&
      !/succeeded|failed|error|cancel|abort/i.test(entry.log);

    while (true) {
      const entries = await this.getSessionLog(entrySystemId);
      options.onPoll?.(entries);
      const active = entries.filter(isActive);
      if (active.length === 0) {
        return entries;
      }
      if (Date.now() >= deadline) {
        const summary = active.map((a) => `${a.session} (${a.event}: ${a.log})`).join(", ");
        throw new Error(
          `Timed out waiting for entry system ${entrySystemId} to become idle after ${timeoutMs}ms. Active: ${summary}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  async getDataCommHistory(
    options: { allPages?: boolean } = {}
  ): Promise<DataCommHistoryEntry[]> {
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("DataCommHistory.aspx", { tz: session.timezone });
    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        const rows = await readWebDataGrid(popup, "grdDataCommHist", {
          allPages: options.allPages ?? false,
          timeoutMs: this.timeoutMs,
        });
        return rows.map((r) => {
          const vals = Object.values(r);
          return {
            date: String(r.Date ?? r.CommDate ?? vals[0] ?? ""),
            time: String(r.Time ?? r.CommTime ?? vals[1] ?? ""),
            dataCommType: String(r.DataCommType ?? r.CommType ?? vals[2] ?? ""),
            raw: r,
          };
        });
      },
      this.timeoutMs
    );
  }

  async getServerMessages(): Promise<ServerMessageResult> {
    const session = await this.getSessionContext();
    const status = await this.page.evaluate(
      ({ guid, userId }: { guid: string; userId: string }) =>
        new Promise<string>((resolve) => {
          if (!window.PageMethods?.getServerMsgStatus) {
            resolve("Unknown");
            return;
          }
          window.PageMethods.getServerMsgStatus(
            guid,
            userId,
            (res) => resolve(res),
            () => resolve("Unknown")
          );
        }),
      { guid: session.guid, userId: session.userId }
    );

    const url = await this.buildPopupUrl("ServerMessages.aspx");
    const messages = await withPopupPage(
      this.context,
      url,
      (popup) =>
        readWebDataGrid(popup, "grdMessageLog", { allPages: true, timeoutMs: this.timeoutMs }),
      this.timeoutMs
    );

    return { status, messages };
  }

  async getChangeLog(entrySystemId: string, entrySystemName = ""): Promise<ChangeLogEntry[]> {
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("ChangeLog.aspx", {
      type: "residents",
      id: entrySystemId,
      name: entrySystemName,
      tz: session.timezone,
    });
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => {
          const headers = Array.from(document.querySelectorAll(".accordionHeader"));
          return headers.map((hdr) => {
            const content = hdr.nextElementSibling;
            const changes: Array<{ fieldName: string; oldValue: string; newValue: string }> = [];
            if (content) {
              const trs = Array.from(content.querySelectorAll("tr")).slice(1);
              for (const tr of trs) {
                const tds = Array.from(tr.querySelectorAll("td")).map((td) =>
                  td.textContent?.replace(/\u00a0/g, "").trim() ?? ""
                );
                if (tds.length >= 3) {
                  changes.push({
                    fieldName: tds[0] ?? "",
                    oldValue: tds[1] ?? "",
                    newValue: tds[2] ?? "",
                  });
                }
              }
            }
            const headerSpans = Array.from(hdr.querySelectorAll("span"))
              .map((sp) => sp.textContent?.replace(/\s+/g, " ").trim() ?? "")
              .filter(Boolean);
            const cleanHeader =
              headerSpans.length > 0
                ? headerSpans.join(" | ")
                : hdr.textContent?.replace(/\s+/g, " ").trim() ?? "";
            return {
              header: cleanHeader,
              timestamp: headerSpans[0],
              targetName: headerSpans[1],
              action: headerSpans[2],
              changes,
            };
          });
        }),
      this.timeoutMs
    );
  }

  async getPreferences(): Promise<PreferencesConfig> {
    const url = await this.buildPopupUrl("Preferences.aspx");
    return withPopupPage(
      this.context,
      url,
      (popup) =>
        popup.evaluate(() => ({
          historyEntries: Number(
            (document.getElementById("txtHistoryEntries") as HTMLInputElement | null)?.value ?? 0
          ),
        })),
      this.timeoutMs
    );
  }

  async updatePreferences(historyEntries: number): Promise<void> {
    const url = await this.buildPopupUrl("Preferences.aspx");
    await withPopupPage(
      this.context,
      url,
      async (popup) => {
        await setInputValue(popup, "txtHistoryEntries", String(historyEntries));
        await waitForAsyncPostBack(popup, () => popup.click("#btnSave"), this.timeoutMs);
      },
      this.timeoutMs
    );
  }

  async allowUpload(entrySystemIds: string | string[]): Promise<AllowUploadResult> {
    const ids = toStringArray(entrySystemIds);
    const url = await this.buildPopupUrl("AllowUpload.aspx");

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        if (await popup.locator("#btnClear").count()) {
          await waitForAsyncPostBack(popup, () => popup.click("#btnClear"), this.timeoutMs).catch(
            () => {}
          );
        }
        for (const id of ids) {
          await setGridCheckboxCell(popup, "grdAllowUpload", id, "AllowUpload", true, {
            commit: true,
            timeoutMs: this.timeoutMs,
          });
        }
        await waitForAsyncPostBack(popup, () => popup.click("#btnOK"), this.timeoutMs);
        const message =
          (await popup.locator("#lblMsg").textContent().catch(() => ""))?.trim() ?? "";
        return { entrySystemIds: ids, message };
      },
      this.timeoutMs
    );
  }

  async changePhoneOrMasterCode(input: ChangePhoneMasterCodeInput): Promise<string> {
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("EntrySystemChangePhoneMC.aspx", {
      tz: session.timezone,
      tzid: session.timezoneId,
    });

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        await setInputValue(popup, "txtExistingPhone", input.existingPhone);
        await setInputValue(popup, "txtExistingMasterCode", input.existingMasterCode);
        await setInputValue(popup, "txtNewPhone", input.newPhone);
        await setInputValue(popup, "txtNewMasterCode", input.newMasterCode);
        await setInputValue(popup, "txtLoginID", input.loginId);
        await setInputValue(popup, "txtPassword", input.password);
        await Promise.all([
          popup.waitForLoadState("domcontentloaded", { timeout: this.timeoutMs }),
          popup.click("#btnChangePhoneMC"),
        ]);
        return (await popup.locator("#lblMsg").textContent().catch(() => ""))?.trim() ?? "";
      },
      this.timeoutMs
    );
  }

  async resetLastTransactionAddress(phone: string, masterCode: string): Promise<string> {
    const session = await this.getSessionContext();
    const url = await this.buildPopupUrl("ResetLastTransactionAddress.aspx", {
      tz: session.timezone,
      tzid: session.timezoneId,
      lu: session.localUser ? "True" : "False",
    });

    return withPopupPage(
      this.context,
      url,
      async (popup) => {
        await setInputValue(popup, "txtPhone", phone);
        await setInputValue(popup, "txtMasterCode", masterCode);
        await Promise.all([
          popup.waitForLoadState("domcontentloaded", { timeout: this.timeoutMs }),
          popup.click("#btnReset"),
        ]);
        return (await popup.locator("#lblMsg").textContent().catch(() => ""))?.trim() ?? "";
      },
      this.timeoutMs
    );
  }

  // ===========================================================================
  // FULL READ-ONLY SNAPSHOT EXTRACTION
  // ===========================================================================

  /**
   * Extracts full snapshots for every entry system (gate) on the account.
   * Strictly read-only.
   */
  async extractAllSystems(): Promise<FullSystemSnapshot[]> {
    const systems = await this.getEntrySystems();
    const snapshots: FullSystemSnapshot[] = [];
    for (const sys of systems) {
      snapshots.push(await this.extractAll(sys.id));
    }
    return snapshots;
  }

  /**
   * Extracts all data for an entry system (defaults to the first entry system on the account).
   * Strictly read-only.
   */
  async extractAll(entrySystemId?: string): Promise<FullSystemSnapshot> {
    const session = await this.getSessionContext();
    const systems = await this.getEntrySystems();
    if (systems.length === 0) {
      throw new Error("No entry systems found on this DK Cloud account.");
    }
    const entrySystem = entrySystemId
      ? systems.find((s) => s.id === entrySystemId)
      : systems[0];
    if (!entrySystem) {
      throw new Error(`Entry system "${entrySystemId}" not found.`);
    }

    const id = entrySystem.id;
    const residents = await this.getResidents(id);
    const vendors = await this.getVendors(id);
    const residentSettings = await this.getResidentSettings(id);
    const systemInfo = await this.getSystemInfo(id);
    const holdOpen = await this.getHoldOpen(id);
    const antiPassBack = await this.getAntiPassBack(id);
    const transactions = await this.getTransactions(id, { allPages: false });
    const scheduledTransfers = await this.getScheduledTransfers();

    // Return main page to Entry Systems cleanly
    await navigateTree(this.page, "EntrySystems", undefined, this.timeoutMs);

    // Fetch popup pages sequentially to avoid ASP.NET SessionState lock contention
    const statistics = await this.getStatistics(id);
    const relays = await this.getRelays(id);
    const relayControl = await this.getRelayControl(id, entrySystem);
    const deviceAssociations = await this.getDeviceAssociations(id);
    const facilityCodes = await this.getFacilityCodes(id);
    const holidays = await this.getHolidaySchedule(id);
    const systemMessage = await this.getSystemMessage(id);
    const relayElevator = await this.getRelayElevator(id);
    const elevatorReferences = await this.getElevatorReferences(id);
    const sessionLog = await this.getSessionLog(id);
    const dataCommHistory = await this.getDataCommHistory();
    const serverMessages = await this.getServerMessages();
    const changeLog = await this.getChangeLog(id, entrySystem.entrySystemName);
    const preferences = await this.getPreferences();

    return {
      extractedAt: new Date().toISOString(),
      session,
      entrySystem,
      statistics,
      residents,
      vendors,
      residentSettings,
      systemInfo,
      holdOpen,
      antiPassBack,
      transactions,
      scheduledTransfers,
      relays,
      relayControl,
      deviceAssociations,
      facilityCodes,
      holidays,
      systemMessage,
      relayElevator,
      elevatorReferences,
      sessionLog,
      dataCommHistory,
      serverMessages,
      changeLog,
      preferences,
    };
  }
}
