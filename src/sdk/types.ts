/**
 * @module sdk/types
 * Domain models, portal projection snapshots, staged cloud mutation steps,
 * and internal HTTP sidecar contracts for DoorKing DK Cloud.
 */

/** Directory tab discriminator used by tab-parameterized CRUD operations. */
export type DirectoryTab = 'resident' | 'vendor';

/** Credentials used to authenticate a DK Cloud portal session. */
export interface DkCloudCredentials {
  /** DK Cloud User ID. */
  username: string;
  /** DK Cloud Password. */
  password: string;
}

/** Authoritative gate binding checked before portal writes and transmits. */
export interface GateBinding {
  /** DK Cloud Entry System ID (numeric string, 1..12 digits). */
  entrySystemId: string;
  /** Normalized gate wire phone number. */
  wirePhone: string;
  /** Gate master code. */
  masterCode: string;
}

/** Options for launching a managed headless Chromium DK Cloud client. */
export interface DoorKingLoginOptions {
  /** DK Cloud User ID. */
  username: string;
  /** DK Cloud Password. */
  password: string;
  /** Base URL (default: `"https://access.doorking.com"`). */
  baseUrl?: string;
  /** Launch browser headless (default: true). */
  headless?: boolean;
  /** Optional browser channel (e.g. `"chrome"` | `"msedge"`). */
  channel?: string;
  /** Explicit Chrome/Chromium executable path (overrides channel and auto-detection). */
  executablePath?: string;
  /** Extra Chromium CLI arguments. */
  launchArgs?: string[];
  /** Default timeout in milliseconds for navigation/postbacks (default: 30000). */
  timeoutMs?: number;
}

/** Active DK Cloud ASP.NET session metadata. */
export interface SessionContext {
  userId: string;
  guid: string;
  timezone: string;
  timezoneId: string;
  localUser: boolean;
}

/** Entry System summary returned from the DK Cloud portal listing. */
export interface EntrySystem {
  id: string;
  entrySystemName: string;
  contactName: string;
  contactPhone: string;
  systemPhone: string;
  masterCode: string;
  permission: string;
  status: string;
  ownerName: string;
}

/** Cards parsed from a directory grid row's primary and extra device columns. */
export interface ParsedGridCards {
  /** Primary device code shown in the grid row. */
  primary: string;
  /** Additional device codes parsed from the `extraDevices` column. */
  extra: string[];
  /** Full normalized card list (`primary` followed by `extra`, omitting blanks). */
  all: string[];
}

/** Card code paired with its per-device note (`null` when it could not be read reliably). */
export interface PortalCard {
  device: string;
  /** Per-device note (up to 80 chars), or `null` when unknown/unreadable. */
  notes: string | null;
}

/** Resident row from the DK Cloud Residents directory tab. */
export interface Resident {
  id: string;
  name: string;
  hide: boolean;
  areaCode: string;
  phone: string;
  directoryCode: string;
  entryCode: string;
  securityLevel: string;
  deviceType: string;
  device: string;
  multiDevice: string;
  floor: string;
  elevatorRefno: string | number;
  notes: string;
  extraDevices: string;
  /** Parsed card entries (`notes` is `null` from summary grid reads until device grids are read). */
  cards: PortalCard[];
}

/** Mutable fields accepted when creating or updating a Resident. */
export interface ResidentInput {
  name?: string;
  hide?: boolean;
  areaCode?: string;
  phone?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string | number;
  notes?: string;
}

/** Device/card record attached to a Resident or Vendor entry. */
export interface ResidentDevice {
  residentId: string;
  deviceId: string;
  deviceType: string;
  device: string;
  /** Per-device note, or `null` when the portal cell was null/unreadable. */
  notes: string | null;
}

/** Tab-neutral alias for {@link ResidentDevice}. */
export type DirectoryDevice = ResidentDevice;

/** Mutable fields accepted when attaching a card/device to a Resident or Vendor. */
export interface ResidentDeviceInput {
  device: string;
  notes?: string;
}

/** Filter fields accepted by directory search queries. */
export interface ResidentSearchQuery {
  name?: string;
  areaCode?: string;
  phone?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  deviceType?: string;
  deviceNumber?: string;
  floor?: string;
  elevatorRef?: string;
  notes?: string;
}

/** Custom column header labels for Residents and Vendors tabs. */
export interface ResidentSettings {
  residentHeader: string;
  vendorHeader: string;
}

/** Vendor row from the DK Cloud Vendors directory tab. */
export interface Vendor {
  id: string;
  name: string;
  directoryCode: string;
  entryCode: string;
  securityLevel: string;
  deviceType: string;
  device: string;
  multiDevice: string;
  floor: string;
  elevatorRefno: string | number;
  notes: string;
  extraDevices: string;
  /** Parsed card entries (`notes` is `null` from summary grid reads until device grids are read). */
  cards: PortalCard[];
}

/** Mutable fields accepted when creating or updating a Vendor. */
export interface VendorInput {
  name?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string | number;
  notes?: string;
}

/** Per-relay tone and entry-code range configuration on `SysInfo`. */
export interface RelayToneConfig {
  relayIndex: 0 | 1 | 2;
  momentary: string;
  hold: string;
  release: string;
  hold1Hr: string;
  postal: boolean;
  rotary: boolean;
  entryCodeFrom: string;
  entryCodeTo: string;
}

/** Entry system hardware/behavior configuration from `SysInfo` (dropdowns exposed as trimmed visible labels). */
export interface SystemInfo {
  memory: string;
  talkTime: string;
  digitsInDirCode: string;
  antiPassBackEnabled: boolean;
  serviceType: string;
  modelNumber: string;
  areaCodes: string;
  areaCodesOptions: string[];
  dialFirst: string;
  relays: RelayToneConfig[];
  transactionsEnabled: boolean;
  interfaceWith: boolean;
  trackerEnabled: boolean;
  multipleSystems: boolean;
  baudRate: string;
  timeZone: string;
}

/** Partial update payload for `SysInfo` (read-only identity fields and option lists omitted). */
export type SystemInfoUpdate = Partial<
  Omit<SystemInfo, 'relays' | 'memory' | 'digitsInDirCode' | 'modelNumber' | 'areaCodesOptions'>
> & {
  relays?: Array<Partial<RelayToneConfig> & { relayIndex: 0 | 1 | 2 }>;
};

/** Seven-day boolean schedule mask. */
export interface DaysOfWeek {
  sun: boolean;
  mon: boolean;
  tue: boolean;
  wed: boolean;
  thu: boolean;
  fri: boolean;
  sat: boolean;
}

/** Hold-open schedule slot (`1..7` regular, `999` holiday). */
export interface HoldOpenSlot {
  slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Map of relay index `0..18` -> checked. */
  relays: Record<number, boolean>;
}

/** Security level time-zone configuration (`"02".."30"`, TZ `1..4`). */
export interface SecurityLevelConfig {
  /** Editable two-digit security level string, e.g. `"02".."30"`. */
  level: string;
  /** Time zone `1..4` (`4` is `"HOL"` when `holidaysForSecurityLevels` is enabled). */
  timeZone: 1 | 2 | 3 | 4;
  /** Current button label shown on the page (`"TZ1"` | `"TZ2"` | `"TZ3"` | `"TZ4"` | `"HOL"`). */
  timeZoneLabel?: string;
  /** True when `timeZone === 4` and Holidays For Security Levels is enabled. */
  isHolidayMode?: boolean;
  description: string;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relays: Record<number, boolean>;
  /** Floor `1..64` -> `{ label, enabled }` (sparse; absent floor rows are omitted). */
  floors: Record<number, { label: string; enabled: boolean }>;
}

/** Anti-Pass Back configuration page state (dropdowns exposed as trimmed visible labels). */
export interface AntiPassBackConfig {
  mode: string;
  modeOptions: string[];
  recordFacilityCounterEvery: string;
  recordFacilityCounterEveryOptions: string[];
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relaysIn: Record<number, boolean>;
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relaysOut: Record<number, boolean>;
  resyncAllDevices: boolean;
  enableResyncList: boolean;
  resyncList: [string, string, string, string, string];
  resetFacilityCounter: boolean;
  facilityCounter: string;
  enableScheduledResyncAll: boolean;
  scheduledResyncDays: DaysOfWeek;
  scheduledResyncTime: string;
}

/** Partial update payload for Anti-Pass Back (read-only option lists omitted). */
export type AntiPassBackUpdate = Partial<
  Omit<AntiPassBackConfig, 'modeOptions' | 'recordFacilityCounterEveryOptions'>
>;

/** Single transaction log record from DK Cloud. */
export interface TransactionRecord {
  seq: string;
  entrySystemName: string;
  tranDate: string;
  tranTime: string;
  event: string;
  device: string;
  name: string;
  access: string;
  relay: string;
  apb: string;
}

/** Per-system enrollment row on `ScheduledTransfers`. */
export interface ScheduledTransferSystem {
  entrySystemId: string;
  enabled: boolean;
  name: string;
  schedA: boolean;
  schedB: boolean;
  schedC: boolean;
  schedD: boolean;
  lastActivity: string | null;
  modifiedSince: string;
  lastReceived: string | null;
}

/** Schedule slot `A`–`D` definition on `ScheduledTransfers`. */
export interface ScheduledTransferSlot {
  slot: 'A' | 'B' | 'C' | 'D';
  days: DaysOfWeek;
  sendData: boolean;
  receiveTransactions: boolean;
  repeat: boolean;
  time: string;
}

/** Combined `ScheduledTransfers` systems and slot definitions. */
export interface ScheduledTransfersData {
  systems: ScheduledTransferSystem[];
  slots: ScheduledTransferSlot[];
}

/** Relay row from `Relays.aspx`. */
export interface RelayConfig {
  index: number;
  header: string;
  holdOpen: boolean;
  description: string;
  /** Relay time formatted as 2-digit seconds (empty for Tracker expansion relays `3..18`). */
  time: string;
}

/** Full `Relays.aspx` configuration including Tracker expansion board toggles. */
export interface RelaysPageConfig {
  relays: RelayConfig[];
  tracker1Available: boolean;
  tracker1Enabled: boolean;
  tracker2Available: boolean;
  tracker2Enabled: boolean;
}

/** Options for toggling Tracker expansion boards during relay updates. */
export interface UpdateRelaysOptions {
  /** Enable/disable Tracker expansion board 1 (relays `11..18`). */
  tracker1Enabled?: boolean;
  /** Enable/disable Tracker expansion board 2 (relays `3..10`). */
  tracker2Enabled?: boolean;
}

/** Tracker expansion board ranges toggled during an apply (`tracker2` = relays `3..10`, `tracker1` = relays `11..18`). */
export type TrackerRange = 'tracker1' | 'tracker2';

/**
 * Relay row expected before an `update_relays` step (omits derived `holdOpen`).
 * When Tracker child switches were hidden before enabling, `time` on relays `1..2`
 * may be omitted and is skipped during pre-write comparison.
 */
export type RelayExpectedBeforeRow = Omit<RelayConfig, 'holdOpen' | 'time'> & { time?: string };

/**
 * Expected state before an `update_relays` step.
 * Relay `holdOpen` indicators are derived from Hold Open slots and omitted.
 * When Tracker is off, `tracker1Enabled`/`tracker2Enabled` and availability flags
 * may be omitted and are skipped during pre-write comparison.
 */
export interface RelaysExpectedBefore {
  relays: RelayExpectedBeforeRow[];
  tracker1Available?: boolean;
  tracker1Enabled?: boolean;
  tracker2Available?: boolean;
  tracker2Enabled?: boolean;
}

/** Live relay control status item. */
export interface RelayControlItem {
  relayCode: string;
  description: string;
  active: boolean;
  inactive: boolean;
}

/** Live relay control page state. */
export interface RelayControlState {
  relays: RelayControlItem[];
  autoRefresh: boolean;
  message?: string;
}

/** Mass-enabled device association entry. */
export interface DeviceAssociationEntry {
  index: number;
  device: string;
  from: string;
  to: string;
}

/** Facility codes configuration (`1..10`). */
export interface FacilityCodesConfig {
  enabled: boolean;
  codes: Array<{ index: number; value: string }>;
}

/** Single holiday entry (`seq` `1..32` on Series 30 hardware). */
export interface HolidayEntry {
  seq: number;
  name: string;
  month: string;
  day: string;
}

/** Holiday schedule configuration page state. */
export interface HolidayScheduleConfig {
  /** When true, TZ4 on all Security Levels becomes the Holiday schedule (`"HOL"`). */
  holidaysForSecurityLevels: boolean;
  holidays: HolidayEntry[];
}

/**
 * System display message snapshot read from `SysMsg.aspx`: the active mode plus
 * both text sets. Eight-line inputs are modeled as the portal's own two groups
 * of four 20-char fields because the mapping of `txt8LineMsg1..4` and
 * `txt8LineInstr1..4` onto `displayLine1..8` is unconfirmed.
 */
export interface SystemMessageConfig {
  mode: 'Single Line' | '8 Line';
  singleLineMessage: string;
  singleLineInstructions: string;
  /** Four 20-char message inputs (`txt8LineMsg1..4`). */
  eightLineMessages: [string, string, string, string];
  /** Four 20-char instruction inputs (`txt8LineInstr1..4`). */
  eightLineInstructions: [string, string, string, string];
}

/** Mode-discriminated update payload for `SysMsg.aspx` (never switches display mode). */
export type SystemMessageUpdate =
  | {
      mode: 'Single Line';
      singleLineMessage?: string;
      singleLineInstructions?: string;
    }
  | {
      mode: '8 Line';
      eightLineMessages?: [string, string, string, string];
      eightLineInstructions?: [string, string, string, string];
    };

/** Relay-to-elevator permission matrix (`matrix[relayIndex][1..8]`). */
export interface RelayElevatorMatrix {
  matrix: Record<number, Record<number, boolean>>;
}

/** Single elevator reference entry. */
export interface ElevatorReferenceEntry {
  index: number;
  text: string;
  elevators: Record<number, boolean>;
}

/** Entry system summary counts. */
export interface EntrySystemStats {
  residents: number;
  vendors: number;
  entryCodes: number;
  directoryCodes: number;
  assignedDevices: number;
  massEnabled: number;
  areaCodes: number;
}

/** Single row from the portal Session Log. */
export interface SessionLogEntry {
  date: string;
  time: string;
  session: string;
  event: string;
  status: string;
  log: string;
}

/** Options controlling `waitForIdle` polling. */
export interface WaitForIdleOptions {
  /** Polling interval in milliseconds (default: 3000). */
  pollIntervalMs?: number;
  /** Maximum wait time in milliseconds (default: 120000). */
  timeoutMs?: number;
  /** Optional abort signal used to cancel completion polling (e.g. during shutdown). */
  signal?: AbortSignal;
}

/** Dispatch, deadline, and abort options for staged transmit execution. */
export interface TransmitExecutionOptions {
  deadlineAt: number;
  settleDeadlineAt: number;
  signal: AbortSignal;
  onDispatch: () => void;
  /** Called once SendData.aspx confirms acceptance with the Send page receipt (not a SessionLog ID). */
  onSendAccepted?: (receiptId: string) => void;
  /** Called once the matching SessionLog `SessionID` (absent from baseline) is pinned. */
  onSessionId: (sessionLogId: string) => void;
  /** Called whenever the matched SessionLog row text changes (while running or terminal). */
  onSessionLog?: (logText: string) => void;
  /** Called with numeric metadata and classified status when the row first appears or changes status. */
  onSessionLogStatus?: (
    event: 'appeared' | 'status_change',
    info: {
      sessionLogId: string;
      status: 'running' | 'succeeded' | 'failed';
      rows: number;
      elapsedS: string;
    },
  ) => void;
}

/** Single entry from DataComm History. */
export interface DataCommHistoryEntry {
  date: string;
  time: string;
  dataCommType: string;
  raw: Record<string, unknown>;
}

/** Result returned from checking portal server messages. */
export interface ServerMessageResult {
  status: 'None' | 'Normal' | 'High' | (string & {});
  messages: Array<Record<string, unknown>>;
}

/** Single field diff in a portal Change Log entry. */
export interface ChangeLogDiff {
  fieldName: string;
  oldValue: string;
  newValue: string;
}

/** Single entry from the portal Change Log. */
export interface ChangeLogEntry {
  header: string;
  timestamp?: string;
  targetName?: string;
  action?: string;
  changes: ChangeLogDiff[];
}

/** Portal account display preferences. */
export interface PreferencesConfig {
  historyEntries: number;
}

/** Options for triggering Send Data on DK Cloud. */
export interface SendDataOptions {
  /** `true` -> Send All Data / Set the Clock (`sendall=y`); `false` -> Send Data Now (`sendall=n`). */
  sendAll?: boolean;
  /** Optional absolute epoch-ms ceiling for waiting on the `#btnOK` postback answer after clicking. */
  settleDeadlineAt?: number;
}

/** Result returned after initiating Send Data. */
export interface SendDataResult {
  entrySystemIds: string[];
  sendAll: boolean;
  message: string;
  /** Send page receipt (`#hdnDataCommSessionID`). Distinct from `SessionLog.aspx` `SessionID`. */
  receiptId: string;
}

/** Result returned after initiating Receive Transactions. */
export interface ReceiveTransactionsResult {
  entrySystemIds: string[];
  message: string;
}

/** Result returned after triggering Allow Upload. */
export interface AllowUploadResult {
  entrySystemIds: string[];
  message: string;
}

/** Input payload for changing a gate phone number and/or master code. */
export interface ChangePhoneMasterCodeInput {
  existingPhone: string;
  existingMasterCode: string;
  newPhone: string;
  newMasterCode: string;
  loginId: string;
  password: string;
}

/** Full read-only portal projection snapshot used by preflight and post-apply verification. */
export interface PortalProjection {
  residents: Resident[];
  vendors: Vendor[];
  residentSettings: ResidentSettings;
  systemInfo: SystemInfo;
  holdOpen: HoldOpenSlot[];
  /** Map keyed by security-level identifier (e.g. `"02:1"`). */
  securityLevels: Record<string, SecurityLevelConfig>;
  antiPassBack: AntiPassBackConfig;
  relaysConfig: RelaysPageConfig;
  deviceAssociations: DeviceAssociationEntry[];
  facilityCodes: FacilityCodesConfig;
  holidays: HolidayScheduleConfig;
  systemMessage: SystemMessageConfig;
  relayElevator: RelayElevatorMatrix;
  elevatorReferences: ElevatorReferenceEntry[];
  /** ISO-8601 UTC timestamp when this projection was captured. */
  fetchedAt: string;
}

/** Staged resident mutation input excluding unverified `floor` writes. */
export type StagedResidentInput = Omit<ResidentInput, 'floor'>;

/** Staged vendor mutation input excluding unverified `floor` writes. */
export type StagedVendorInput = Omit<VendorInput, 'floor'>;

/** Full resident form fields and card multiset expected before an update or delete step. */
export interface ResidentBeforeState {
  fields: {
    name: string;
    hide: boolean;
    areaCode: string;
    phone: string;
    directoryCode: string;
    entryCode: string;
    securityLevel: string;
    floor: string;
    elevatorRefno: string | number;
    notes: string;
  };
  cards: PortalCard[];
}

/** Full vendor form fields and card multiset expected before an update or delete step. */
export interface VendorBeforeState {
  fields: {
    name: string;
    directoryCode: string;
    entryCode: string;
    securityLevel: string;
    floor: string;
    elevatorRefno: string | number;
    notes: string;
  };
  cards: PortalCard[];
}

/** Starting state of one existing directory owner touched by an `/apply` plan. */
export type PlannedOwnerBefore =
  | { tab: 'resident'; directoryCode: string; before: ResidentBeforeState }
  | { tab: 'vendor'; directoryCode: string; before: VendorBeforeState };

/** Shared base fields present on every ordered {@link CloudStep}. */
export interface CloudStepBase {
  /** Stable identifier for this step within an operation's `step_plan`. */
  stepId: string;
}

/** Discriminated union describing every ordered portal mutation executed by `/apply`. */
export type CloudStep =
  | (CloudStepBase & {
      kind: 'delete_resident';
      directoryCode: string;
    })
  | (CloudStepBase & {
      kind: 'delete_vendor';
      directoryCode: string;
    })
  | (CloudStepBase & {
      kind: 'add_resident';
      data: StagedResidentInput;
    })
  | (CloudStepBase & {
      kind: 'add_vendor';
      data: StagedVendorInput;
    })
  | (CloudStepBase & {
      kind: 'update_resident';
      directoryCode: string;
      data: StagedResidentInput;
    })
  | (CloudStepBase & {
      kind: 'update_vendor';
      directoryCode: string;
      data: StagedVendorInput;
    })
  | (CloudStepBase & {
      kind: 'delete_device';
      tab: DirectoryTab;
      directoryCode: string;
      device: string;
    })
  | (CloudStepBase & {
      kind: 'add_device';
      tab: DirectoryTab;
      directoryCode: string;
      data: ResidentDeviceInput;
    })
  | (CloudStepBase & {
      kind: 'update_system_info';
      data: SystemInfoUpdate;
      expectedBefore: SystemInfo;
    })
  | (CloudStepBase & {
      kind: 'update_relays';
      relays: Array<{ index: number; time?: string; holdOpen?: boolean; description?: string }>;
      options?: UpdateRelaysOptions;
      expectedBefore: RelaysExpectedBefore;
    })
  | (CloudStepBase & {
      kind: 'update_hold_open';
      slot: HoldOpenSlot;
      expectedBefore: HoldOpenSlot[];
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_security_level';
      config: SecurityLevelConfig;
      expectedBefore: SecurityLevelConfig;
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_anti_pass_back';
      config: Omit<AntiPassBackConfig, 'modeOptions' | 'recordFacilityCounterEveryOptions'>;
      expectedBefore: AntiPassBackConfig;
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_facility_codes';
      config: FacilityCodesConfig;
      expectedBefore: FacilityCodesConfig;
    })
  | (CloudStepBase & {
      kind: 'update_holidays';
      config: HolidayScheduleConfig;
      expectedBefore: HolidayScheduleConfig;
    })
  | (CloudStepBase & {
      kind: 'update_system_message';
      config: SystemMessageUpdate;
      expectedBefore: SystemMessageConfig;
    })
  | (CloudStepBase & {
      kind: 'update_relay_elevator';
      config: RelayElevatorMatrix;
      expectedBefore: RelayElevatorMatrix;
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_elevator_references';
      references: ElevatorReferenceEntry[];
      expectedBefore: ElevatorReferenceEntry[];
    });

/** Staged sidecar command identifiers used for per-`(operationId, command)` idempotency. */
export type OperationCommand = 'preflight' | 'apply' | 'transmit';

/** In-memory phase reported by a sidecar operation. */
export type OperationPhase =
  | 'preflight'
  | 'preflight_ready'
  | 'applying'
  | 'applied'
  | 'transmitting'
  | 'transmit_complete'
  | 'failed'
  | 'cancelled';

/** Record of a single dispatched or completed write step during `/apply`. */
export interface AppliedStepRecord {
  stepId: string;
  kind: CloudStep['kind'];
  status: 'applied' | 'indeterminate';
  /** ISO-8601 UTC timestamp when this step was dispatched or completed. */
  at: string;
}

/** Structured error payload surfaced on `GET /internal/v1/operations/:id`. */
export interface SidecarOperationError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** Full state returned by `GET /internal/v1/operations/:id`. */
export interface SidecarOperationState {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  progress: {
    completed: number;
    total: number;
    skipped?: number;
    currentStep?: string;
  };
  appliedSteps: AppliedStepRecord[];
  /** Matched `SessionLog.aspx` `SessionID` once pinned (never the Send page receipt). */
  dataCommSessionId: string | null;
  /** Send page `#hdnDataCommSessionID` receipt proving DoorKing accepted the send. */
  sendReceiptId: string | null;
  /** Bounded text of the matched `SessionLog.aspx` row while running or once settled. */
  sessionLog: string | null;
  sendTriggered: boolean;
  activeSendSlots: string[];
  terminalStatus: 'completed' | 'failed' | 'cancelled' | null;
  /** Epoch-ms timestamp granted by `api` until which the sidecar may hold the account; `null` once released. */
  grantUntil: number | null;
  error: SidecarOperationError | null;
}

/** Response returned by `POST /internal/v1/operations/:id/lease`. */
export interface LeaseRenewalResponse {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
  grantUntil: number;
}

/** Response returned by `GET /health` (unauthenticated). */
export interface SidecarHealthResponse {
  ok: boolean;
  uptimeMs: number;
  activeSessions: number;
  maxSessions: number;
  browserConnected: boolean;
}

/** Sanitized entry system item returned by `POST /internal/v1/discover`. */
export interface DiscoverEntrySystem {
  id: string;
  entrySystemName: string;
  systemPhone: string;
  masterCode: string;
  permission: string;
  status: string;
  usable: boolean;
  unusableReason: 'permission' | 'status' | null;
}

/** Response returned by `POST /internal/v1/discover`. */
export interface DiscoverResponse {
  systems: DiscoverEntrySystem[];
}

/** Response returned by `202` async command endpoints (`/operations`, `/apply`, `/transmit`, `/card-notes`). */
export interface OperationAcceptedResponse {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
}

/** Response returned by `GET /internal/v1/operations/:id/projection?phase=preflight|applied`. */
export interface OperationProjectionResponse {
  operationId: string;
  phase: 'preflight' | 'applied';
  fetchedAt: string;
  projection: PortalProjection;
}

/** One owner requested on `POST /internal/v1/operations/:id/card-notes`. */
export interface CardNotesOwnerRequest {
  tab: DirectoryTab;
  directoryCode: string;
}

/** Per-owner cards and device notes returned by `GET /internal/v1/operations/:id/card-notes`. */
export interface CardNotesOwnerResult {
  tab: DirectoryTab;
  directoryCode: string;
  cards: PortalCard[];
}

/** Response returned by `GET /internal/v1/operations/:id/card-notes`. */
export interface OperationCardNotesResponse {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
  status: 'running' | 'done' | 'failed';
  completed: number;
  total: number;
  /** Epoch-ms timestamp granted by `api` until which the sidecar may hold the account; `null` once released. */
  grantUntil: number | null;
  owners?: CardNotesOwnerResult[];
  error?: SidecarOperationError;
}

/** Response returned by synchronous `POST /internal/v1/operations/:id/cancel`. */
export interface CancelOperationResponse {
  operationId: string;
  phase: 'cancelled';
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
}
