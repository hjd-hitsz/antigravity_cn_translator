export type TranslationPriority = "high" | "normal";

export interface BridgeContext {
  conversationId: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  appDataDir?: string;
  workspacePaths?: string[];
  cwd?: string;
  modelName?: string;
  lastUserInput?: string;
  stepIdx?: number;
  updatedAt: string;
}

export interface LsRuntimeInfo {
  lsAddress: string;
  csrfToken: string;
  appDataDir?: string;
  source?: "env" | "hook" | "daemon-file" | "sync";
  pid?: number;
  updatedAt: string;
}

export interface ConversationAnnotations {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  tags?: string[];
  conversationGroupId?: string;
}

export interface ConversationState {
  summary?: string;
  runState?: string;
  updateTime?: string;
}

export interface ConversationMetadata {
  createTime?: string;
  projectId?: string;
  environmentId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  tags?: string[];
}

export interface Conversation {
  id: string;
  metadata?: ConversationMetadata;
  annotations?: ConversationAnnotations;
  state?: ConversationState;
}

export interface ConversationListResponse {
  conversations?: Conversation[];
  nextPageToken?: string;
}

export type TitleRecordMode = "auto" | "manual" | "batch";

export interface TitleRecord {
  originalTitle: string;
  translatedTitle: string;
  locked: boolean;
  mode: TitleRecordMode;
  updatedAt: string;
}

export interface TitleTranslatorSettings {
  autoTranslateTitles: boolean;
}

export interface TitleStoreData {
  settings: TitleTranslatorSettings;
  records: Record<string, TitleRecord>;
}

export interface ThoughtSection {
  originalHeading: string;
  translatedHeading: string;
  originalBody: string;
  translatedBody: string;
  state: "translated" | "translating" | "original" | "error";
  error?: string;
}

export interface ThoughtEntry {
  stepIndex: number;
  createdAt?: string;
  model?: string;
  toolNames: string[];
  sections: ThoughtSection[];
}

export interface ThoughtTurn {
  turnId: string;
  turnIndex: number;
  userStepIndex?: number;
  userPrompt: string;
  userCreatedAt?: string;
  entries: ThoughtEntry[];
}

export interface ThoughtSnapshot {
  conversationId: string;
  status: "ready" | "translating" | "empty" | "error";
  totalSteps: number;
  entries: ThoughtEntry[];
  turns: ThoughtTurn[];
  transcriptPath?: string;
  error?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  onDiskVersion: string;
  pendingRestartVersion?: string;
  latestVersion?: string;
  hasUpdate: boolean;
  repo: string;
  pluginRoot: string;
  installKind: "installed-plugin" | "dev-repo" | "unknown";
  canAutoInstall: boolean;
  cannotInstallReason?: string;
  releaseTag?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  assetUrl?: string;
  assetSize?: number;
  sha256Url?: string;
  targetPlatform?: string;
  checkedAt: string;
  cached: boolean;
  source?: "github-api" | "github-web";
  error?: string;
}

export interface UpdateInstallResult {
  upgraded: boolean;
  previousVersion: string;
  installedVersion: string;
  method: "agy-cli" | "direct-swap" | "in-place-sync";
  pluginRoot: string;
  releaseTag?: string;
  releaseUrl?: string;
  restartRequired: boolean;
  restartHint: string;
}
