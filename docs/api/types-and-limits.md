# Types & Constants

All interfaces and `FIELD_LIMITS` are exported directly from `"doorking-cloud-sdk"`.

```ts
import {
  DoorKingClient,
  FIELD_LIMITS,
  type EntrySystem,
  type Resident,
  type FullSystemSnapshot,
} from 'doorking-cloud-sdk';
```

## Connection & Session

```ts
interface DoorKingLoginOptions {
  username: string;
  password: string;
  baseUrl?: string;
  headless?: boolean;
  channel?: string;
  executablePath?: string;
  launchArgs?: string[];
  timeoutMs?: number;
}

interface DoorKingCdpOptions {
  cdpUrl: string;
  baseUrl?: string;
  timeoutMs?: number;
}

interface SessionContext {
  userId: string;
  guid: string;
  timezone: string;
  timezoneId: string;
  localUser: boolean;
}
```

## Entry Systems, Residents, Devices & Vendors

```ts
interface EntrySystem {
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

interface Resident {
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

interface ResidentInput {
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

interface ResidentDevice {
  residentId: string;
  deviceId: string;
  deviceType: string;
  device: string;
  notes: string;
}

interface ResidentDeviceInput {
  device: string;
  notes?: string;
}

interface ResidentSearchQuery {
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

interface ResidentSettings {
  residentHeader: string;
  vendorHeader: string;
}

interface Vendor {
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

interface VendorInput {
  name?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string | number;
  notes?: string;
}
```

## Schedules, Security & Configuration

```ts
interface DaysOfWeek {
  sun: boolean;
  mon: boolean;
  tue: boolean;
  wed: boolean;
  thu: boolean;
  fri: boolean;
  sat: boolean;
}

interface RelayToneConfig {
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

interface SystemInfo {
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

interface HoldOpenSlot {
  slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  relays: Record<number, boolean>;
}

interface SecurityLevelConfig {
  level: string;
  timeZone: 1 | 2 | 3 | 4;
  timeZoneLabel?: string;
  isHolidayMode?: boolean;
  description: string;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  relays: Record<number, boolean>;
  floors: Record<number, { label: string; enabled: boolean }>;
}

interface AntiPassBackConfig {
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

interface RelayConfig {
  index: number;
  header: string;
  holdOpen: boolean;
  description: string;
  time: string;
}

interface RelaysPageConfig {
  relays: RelayConfig[];
  tracker1Available: boolean;
  tracker1Enabled: boolean;
  tracker2Available: boolean;
  tracker2Enabled: boolean;
}

// `update_relays.expectedBefore` uses `RelaysExpectedBefore`, where `tracker1Available`
// and `tracker2Available` are optional. When either flag is omitted, comparison checks
// only the listed relay rows (by `index`) and enabled flags, allowing rows revealed by
// Tracker while still conflicting on a changed or missing listed row.
type RelaysExpectedBefore = Omit<RelaysPageConfig, 'tracker1Available' | 'tracker2Available'> &
  Partial<Pick<RelaysPageConfig, 'tracker1Available' | 'tracker2Available'>>;

interface UpdateRelaysOptions {
  tracker1Enabled?: boolean;
  tracker2Enabled?: boolean;
}

interface RelayControlItem {
  relayCode: string;
  description: string;
  active: boolean;
  inactive: boolean;
}

interface RelayControlState {
  relays: RelayControlItem[];
  autoRefresh: boolean;
  message?: string;
}

interface DeviceAssociationEntry {
  index: number;
  device: string;
  from: string;
  to: string;
}

interface FacilityCodesConfig {
  enabled: boolean;
  codes: Array<{ index: number; value: string }>;
}

interface HolidayEntry {
  seq: number;
  name: string;
  month: string;
  day: string;
}

interface HolidayScheduleConfig {
  holidaysForSecurityLevels: boolean;
  holidays: HolidayEntry[];
}

interface SystemMessageConfig {
  mode: 'Single Line' | '8 Line';
  singleLineMessage: string;
  singleLineInstructions: string;
}

interface RelayElevatorMatrix {
  matrix: Record<number, Record<number, boolean>>;
}

interface ElevatorReferenceEntry {
  index: number;
  text: string;
  elevators: Record<number, boolean>;
}
```

## Transactions, Logs, Actions & Full Snapshot

```ts
interface TransactionRecord {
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

interface ScheduledTransferSystem {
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

interface ScheduledTransferSlot {
  slot: 'A' | 'B' | 'C' | 'D';
  days: DaysOfWeek;
  sendData: boolean;
  receiveTransactions: boolean;
  repeat: boolean;
  time: string;
}

interface ScheduledTransfersData {
  systems: ScheduledTransferSystem[];
  slots: ScheduledTransferSlot[];
}

interface EntrySystemStats {
  residents: number;
  vendors: number;
  entryCodes: number;
  directoryCodes: number;
  assignedDevices: number;
  massEnabled: number;
  areaCodes: number;
}

interface SessionLogEntry {
  date: string;
  time: string;
  session: string;
  event: string;
  status: string;
  log: string;
}

interface WaitForIdleOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  onPoll?: (entries: SessionLogEntry[]) => void;
}

interface DataCommHistoryEntry {
  date: string;
  time: string;
  dataCommType: string;
  raw: Record<string, unknown>;
}

interface ServerMessageResult {
  status: 'None' | 'Normal' | 'High' | string;
  messages: Array<Record<string, unknown>>;
}

interface ChangeLogDiff {
  fieldName: string;
  oldValue: string;
  newValue: string;
}

interface ChangeLogEntry {
  header: string;
  timestamp?: string;
  targetName?: string;
  action?: string;
  changes: ChangeLogDiff[];
}

interface PreferencesConfig {
  historyEntries: number;
}

interface SendDataOptions {
  sendAll?: boolean;
  rememberSelections?: boolean;
}

interface SendDataResult {
  entrySystemIds: string[];
  sendAll: boolean;
  message: string;
  dataCommSessionId: string;
}

interface ReceiveTransactionsResult {
  entrySystemIds: string[];
  message: string;
}

interface AllowUploadResult {
  entrySystemIds: string[];
  message: string;
}

interface ChangePhoneMasterCodeInput {
  existingPhone: string;
  existingMasterCode: string;
  newPhone: string;
  newMasterCode: string;
  loginId: string;
  password: string;
}

// Current sidecar contract note: `readFullProjection()` returns `PortalProjection`, which
// omits `entrySystem` (no master code) and `scheduledTransfers` (no sibling systems);
// it still verifies the binding and returns `activeSendSlots` separately.
interface FullSystemSnapshot {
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
```
