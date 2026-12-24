export type JobSourceId =
  | 'gupy'
  | 'ciee'
  | 'nube'
  | 'linkedin'
  | 'superestagios'
  | 'iel'
  | 'empregare'
  | 'email'
  | 'monitor'
  | 'manual';

export type WorkModality = 'presencial' | 'hibrido' | 'remoto' | 'nao_informado';

export interface CustomCourse {
  id: string;
  name: string;
  keywords: string[];
}

export interface GupySourceSettings {
  enabled: boolean;
  maxPages: number;
}

export interface CieeSourceSettings {
  enabled: boolean;
  maxPagesPerCity: number;
}

export interface NubeSourceSettings {
  enabled: boolean;
  maxPages: number;
  fetchDetails: boolean;
}

export interface LinkedInSourceSettings {
  enabled: boolean;
  maxPages: number;
  fetchDetails: boolean;
}

export interface SuperEstagiosSourceSettings {
  enabled: boolean;
  higherEducationOnly: boolean;
  fetchDetails: boolean;
}

export interface IelSourceSettings {
  enabled: boolean;
  maxPagesPerCity: number;
  higherEducationOnly: boolean;
}

export interface EmpregareSourceSettings {
  enabled: boolean;
  maxPages: number;
  fetchDetails: boolean;
}

export interface EmailAlertsSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  mailbox: string;
  markAsSeen: boolean;
}

export interface JobSourcesSettings {
  gupy: GupySourceSettings;
  ciee: CieeSourceSettings;
  nube: NubeSourceSettings;
  linkedin: LinkedInSourceSettings;
  superestagios: SuperEstagiosSourceSettings;
  iel: IelSourceSettings;
  empregare?: EmpregareSourceSettings;
  email: EmailAlertsSettings;
}

export interface SearchSettings {
  schedulerEnabled: boolean;
  intervalMinutes: number;
  activeHoursEnabled: boolean;
  activeStartHour: number;
  activeEndHour: number;
  includeRemote: boolean;
  includeHybrid: boolean;
  enabledCourseIds: string[];
  customCourses: CustomCourse[];
  enabledCityIds: string[];
  customCities: string[];
  extraKeywords: string[];
  excludeKeywords: string[];
  sources: JobSourcesSettings;
}

export interface TelegramTarget {
  id: string;
  chatId: string;
  name: string;
  type: 'channel' | 'group';
  enabled: boolean;
}

export interface WhatsAppTarget {
  id: string;
  jid: string;
  name: string;
  participantsCount?: number;
  enabled: boolean;
}

export interface TelegramSettings {
  botToken: string;
  adminIds: string[];
  targets: TelegramTarget[];
}

export interface WhatsAppSettings {
  targets: WhatsAppTarget[];
  adminPhones: string[];
}

export interface ImageOcrSettings {
  geminiApiKey?: string;
  geminiModel?: string;
  ocrSpaceApiKey?: string;
}

export interface DispatchSettings {
  delayMinMs: number;
  delayMaxMs: number;
  dedupRetentionDays: number;
  maxJobsPerCycle: number;
  showMissingCompensation?: boolean;
  sendingPaused?: boolean;
  manualKeywords?: string[];
  ocr?: ImageOcrSettings;
  telegramLinkLabel: string;
  template: string;
}

export interface MonitoredTelegramSource {
  id: string;
  identifier: string;
  name: string;
  enabled: boolean;
}

export interface MonitoredWhatsAppSource {
  jid: string;
  name: string;
  participantsCount?: number;
  enabled: boolean;
}

export interface TelegramUserbotSettings {
  apiId: string;
  apiHash: string;
  sessionString: string;
}

export interface MonitorSettings {
  enabled: boolean;
  filterByCoursesAndCities: boolean;
  stripSourceMentions: boolean;
  appendFooter: string;
  ignoreKeywords: string[];
  telegramUserbot: TelegramUserbotSettings;
  telegramSources: MonitoredTelegramSource[];
  whatsappSources: MonitoredWhatsAppSource[];
}

export interface DigestSettings {
  dailyEnabled: boolean;
  dailyHour: number;
  weeklyEnabled: boolean;
  weeklyDay: number;
  weeklyHour: number;
  monthlyEnabled?: boolean;
  monthlyDay?: number;
  monthlyHour?: number;
  sendEvenIfZero: boolean;
  includeHighlights: boolean;
  maxHighlights: number;
}

export interface DigestState {
  lastDailyDate?: string;
  lastWeeklyKey?: string;
  lastMonthlyKey?: string;
  lastSentAt?: string;
  lastPeriod?: 'daily' | 'weekly' | 'monthly';
}

export interface WebRemoteSettings {
  tunnelAutoStart: boolean;
  publicUrl?: string;
  panelPassword?: string;
  cloudflaredToken?: string;
}

export interface AppConfig {
  telegram: TelegramSettings;
  whatsapp: WhatsAppSettings;
  search: SearchSettings;
  dispatch: DispatchSettings;
  monitor: MonitorSettings;
  digest: DigestSettings;
  web?: WebRemoteSettings;
}

export interface DeliveryRecord {
  channel: 'telegram' | 'whatsapp';
  targetId: string;
  targetName: string;
  ok: boolean;
  error?: string;
}

export interface ScrapedJob {
  source: JobSourceId;
  sourceLabel: string;
  externalId: string;
  title: string;
  company: string;
  city: string;
  state: string;
  locationLabel: string;
  modality: WorkModality;
  stipend?: string;
  benefits?: string;
  schedule?: string;
  description?: string;
  requirements?: string;
  displayCourses?: string[];
  url: string;
  publishedAt?: string;
  deadlineAt?: string;
}

export interface MatchedJob extends ScrapedJob {
  jobKey: string;
  matchedCourses: string[];
  matchedCity?: string;
  matchReason: string;
  whatsappText: string;
  telegramHtml: string;
}

export interface JobHistoryItem {
  id: string;
  jobKey: string;
  createdAt: string;
  source: JobSourceId;
  sourceLabel: string;
  title: string;
  company: string;
  locationLabel: string;
  modality: WorkModality;
  stipend?: string;
  matchedCourses: string[];
  url: string;
  whatsappText: string;
  telegramHtml: string;
  deliveries: DeliveryRecord[];
}

export interface SourceScanStat {
  source: JobSourceId;
  sourceLabel: string;
  enabled: boolean;
  fetchedCount: number;
  matchedCount: number;
  newCount: number;
  dispatchedCount: number;
  error?: string;
  durationMs: number;
}

export interface ScanSummary {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  baselineOnly: boolean;
  totalFetched: number;
  totalMatched: number;
  totalNew: number;
  totalDispatched: number;
  sources: SourceScanStat[];
}

export interface DatabaseSchema {
  config: AppConfig;
  history: JobHistoryItem[];
  seenJobs: Record<string, string>;
  lastScan?: ScanSummary;
  digestState?: DigestState;
}
