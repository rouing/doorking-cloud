export interface DoorKingLoginOptions {
  /** DK Cloud User ID */
  username: string;
  /** DK Cloud Password */
  password: string;
  /** Base URL (default: "https://access.doorking.com") */
  baseUrl?: string;
  /** Launch browser headless (default: true) */
  headless?: boolean;
  /** Optional browser channel (e.g. "chrome" | "msedge"). If omitted, auto-detects Playwright Chromium, Chrome, Edge, or Linux Chromium. */
  channel?: string;
  /** Explicit Chrome/Chromium executable path (overrides channel and auto-detection) */
  executablePath?: string;
  /** Extra Chromium CLI arguments (on Linux, --disable-dev-shm-usage and root --no-sandbox are added automatically unless overridden) */
  launchArgs?: string[];
  /** Default timeout in milliseconds for navigation/postbacks (default: 30000) */
  timeoutMs?: number;
}

export interface DoorKingCdpOptions {
  /** CDP endpoint URL, e.g. "http://localhost:9222" */
  cdpUrl: string;
  /** Base URL (default: "https://access.doorking.com") */
  baseUrl?: string;
  /** Default timeout in milliseconds for navigation/postbacks (default: 30000) */
  timeoutMs?: number;
}

export interface SessionContext {
  userId: string;
  guid: string;
  timezone: string;
  timezoneId: string;
  localUser: boolean;
}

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
}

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

export interface ResidentDevice {
  residentId: string;
  deviceId: string;
  deviceType: string;
  device: string;
  notes: string;
}

export interface ResidentDeviceInput {
  device: string;
  notes?: string;
}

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

export interface ResidentSettings {
  residentHeader: string;
  vendorHeader: string;
}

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
}

export interface VendorInput {
  name?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string | number;
  notes?: string;
}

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

export interface SystemInfo {
  memoryValueId: string;
  talkTime: string;
  digitsInDirCode: string;
  antiPassBackEnabled: boolean;
  serviceTypeValueId: string;
  modelNumberValueId: string;
  areaCodesValueId: string;
  dialFirst: string;
  relays: RelayToneConfig[];
  transactionsEnabled: boolean;
  interfaceWith: boolean;
  trackerEnabled: boolean;
  multipleSystems: boolean;
  baudRateValueId: string;
  timeZoneValueId: string;
}

export type SystemInfoUpdate = Partial<
  Omit<SystemInfo, "relays" | "memoryValueId" | "digitsInDirCode" | "modelNumberValueId">
> & {
  relays?: Array<Partial<RelayToneConfig> & { relayIndex: 0 | 1 | 2 }>;
};

export interface DaysOfWeek {
  sun: boolean;
  mon: boolean;
  tue: boolean;
  wed: boolean;
  thu: boolean;
  fri: boolean;
  sat: boolean;
}

export interface HoldOpenSlot {
  /** Slots 1..7 are regular schedules; 999 is the holiday schedule */
  slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Map of relay index 0..18 -> checked */
  relays: Record<number, boolean>;
}

export interface SecurityLevelConfig {
  /** Editable two-digit security level string, e.g. "02".."30" */
  level: string;
  /** Time zone 1..4 (note: timeZone 4 is the Holiday schedule "HOL" when holidaysForSecurityLevels is enabled) */
  timeZone: 1 | 2 | 3 | 4;
  /** Current button label shown on the page ("TZ1" | "TZ2" | "TZ3" | "TZ4" | "HOL") */
  timeZoneLabel?: string;
  /** True when timeZone === 4 and Holidays For Security Levels is enabled ("HOL") */
  isHolidayMode?: boolean;
  description: string;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Relay index 0..18 -> enabled */
  relays: Record<number, boolean>;
  /** Floor 1..64 -> { label, enabled } */
  floors: Record<number, { label: string; enabled: boolean }>;
}

export interface AntiPassBackConfig {
  modeValueId: string;
  recordFacilityCounterEveryValueId: string;
  relaysIn: Record<number, boolean>;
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

export interface ScheduledTransferSlot {
  slot: "A" | "B" | "C" | "D";
  days: DaysOfWeek;
  sendData: boolean;
  receiveTransactions: boolean;
  repeat: boolean;
  time: string;
}

export interface ScheduledTransfersData {
  systems: ScheduledTransferSystem[];
  slots: ScheduledTransferSlot[];
}

export interface RelayConfig {
  index: number;
  header: string;
  holdOpen: boolean;
  description: string;
  /** Relay time formatted as 2-digit seconds (empty for Tracker expansion relays 3..18) */
  time: string;
}

export interface RelaysPageConfig {
  relays: RelayConfig[];
  tracker1Available: boolean;
  tracker1Enabled: boolean;
  tracker2Available: boolean;
  tracker2Enabled: boolean;
}

export interface UpdateRelaysOptions {
  /** Enable/disable Tracker expansion board 1 (relays 11..18) when Tracker is enabled in System Info */
  tracker1Enabled?: boolean;
  /** Enable/disable Tracker expansion board 2 (relays 3..10) when Tracker is enabled in System Info */
  tracker2Enabled?: boolean;
}

export interface RelayControlItem {
  relayCode: string;
  description: string;
  active: boolean;
  inactive: boolean;
}

export interface RelayControlState {
  relays: RelayControlItem[];
  autoRefresh: boolean;
  message?: string;
}

export interface DeviceAssociationEntry {
  index: number;
  device: string;
  from: string;
  to: string;
}

export interface FacilityCodesConfig {
  enabled: boolean;
  /** Indices 1..10 */
  codes: Array<{ index: number; value: string }>;
}

export interface HolidayEntry {
  /** Sequence 1..33 */
  seq: number;
  name: string;
  month: string;
  day: string;
}

export interface HolidayScheduleConfig {
  /** When true, TZ4 on all Security Levels becomes the Holiday schedule ("HOL") */
  holidaysForSecurityLevels: boolean;
  holidays: HolidayEntry[];
}

export interface SystemMessageConfig {
  mode: "Single Line" | "8 Line";
  singleLineMessage: string;
  singleLineInstructions: string;
}

export interface RelayElevatorMatrix {
  /** Map of relayIndex -> map of elevatorIndex (1..8) -> enabled */
  matrix: Record<number, Record<number, boolean>>;
}

export interface ElevatorReferenceEntry {
  index: number;
  text: string;
  elevators: Record<number, boolean>;
}

export interface EntrySystemStats {
  residents: number;
  vendors: number;
  entryCodes: number;
  directoryCodes: number;
  assignedDevices: number;
  massEnabled: number;
  areaCodes: number;
}

export interface SessionLogEntry {
  date: string;
  time: string;
  session: string;
  event: string;
  status: string;
  log: string;
}

export interface WaitForIdleOptions {
  /** Polling interval in milliseconds (default: 3000) */
  pollIntervalMs?: number;
  /** Maximum wait time in milliseconds (default: 120000) */
  timeoutMs?: number;
  /** Optional callback invoked on each poll with the latest SessionLog entries */
  onPoll?: (entries: SessionLogEntry[]) => void;
}

export interface DataCommHistoryEntry {
  date: string;
  time: string;
  dataCommType: string;
  raw: Record<string, unknown>;
}

export interface ServerMessageResult {
  status: "None" | "Normal" | "High" | string;
  messages: Array<Record<string, unknown>>;
}

export interface ChangeLogDiff {
  fieldName: string;
  oldValue: string;
  newValue: string;
}

export interface ChangeLogEntry {
  header: string;
  timestamp?: string;
  targetName?: string;
  action?: string;
  changes: ChangeLogDiff[];
}

export interface PreferencesConfig {
  historyEntries: number;
}

export interface SendDataOptions {
  /** true -> Send All Data / Set the Clock (sendall=y), false -> Send Data Now (sendall=n, default) */
  sendAll?: boolean;
  /** Check "Remember Selections" checkbox */
  rememberSelections?: boolean;
}

export interface SendDataResult {
  entrySystemIds: string[];
  sendAll: boolean;
  message: string;
  dataCommSessionId: string;
}

export interface ReceiveTransactionsResult {
  entrySystemIds: string[];
  message: string;
}

export interface AllowUploadResult {
  entrySystemIds: string[];
  message: string;
}

export interface ChangePhoneMasterCodeInput {
  existingPhone: string;
  existingMasterCode: string;
  newPhone: string;
  newMasterCode: string;
  loginId: string;
  password: string;
}

export interface FullSystemSnapshot {
  extractedAt: string;
  session: SessionContext;
  entrySystem: EntrySystem;
  statistics: EntrySystemStats;
  residents: Resident[];
  vendors: Vendor[];
  residentSettings: ResidentSettings;
  systemInfo: SystemInfo;
  holdOpen: HoldOpenSlot[];
  antiPassBack: AntiPassBackConfig;
  transactions: TransactionRecord[];
  scheduledTransfers: ScheduledTransfersData;
  relays: RelayConfig[];
  relayControl: RelayControlState;
  deviceAssociations: DeviceAssociationEntry[];
  facilityCodes: FacilityCodesConfig;
  holidays: HolidayScheduleConfig;
  systemMessage: SystemMessageConfig;
  relayElevator: RelayElevatorMatrix;
  elevatorReferences: ElevatorReferenceEntry[];
  sessionLog: SessionLogEntry[];
  dataCommHistory: DataCommHistoryEntry[];
  serverMessages: ServerMessageResult;
  changeLog: ChangeLogEntry[];
  preferences: PreferencesConfig;
}
