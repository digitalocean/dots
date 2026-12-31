/**
 * `@digitalocean/dots/sandbox`: DigitalOcean Sandboxes on `/v2/sandboxes`.
 * Hand-written. `make generate` does not touch this folder.
 */
export {
    AgentHandle,
    AgentSandbox,
    type AgentAccessor,
    type AgentApproval,
    type AgentEventsOptions,
    type AgentForkResult,
    type AgentRunOptions,
} from "./agentSandbox.js";
export { Trigger, type TriggerCreateOptions, type TriggerRuns } from "./trigger.js";
export {
    Bash,
    Email,
    ExecStream,
    Image,
    Permissions,
    Secret,
    Slack,
    type Egress,
    type PermissionAction,
    type PermissionsOptions,
    type StreamChunk,
    type ToolRule,
} from "./spec.js";
export { SandboxClient, type SandboxClientOptions } from "./client.js";
export type {
    CronSchedule,
    TriggerBase,
    WebhookSchedule,
    WebhookTriggerResult,
} from "./triggers.js";
export { Pages } from "./pages.js";
export {
    Snapshot,
    type SnapshotCreateOptions,
    type SnapshotInfo,
    type SnapshotListOptions,
    type SnapshotState,
    type SnapshotWaitOptions,
} from "./snapshots.js";
export {
    DEFAULT_PREVIEW_PORTS,
    PreviewUrl,
    type ExposeOptions,
    type PreviewUrlInfo,
    type PreviewUrlState,
    type PreviewUrlWaitOptions,
} from "./ingress.js";
export {
    Workspace,
    type WorkspaceCreateOptions,
    type WorkspaceInfo,
    type WorkspaceListOptions,
    type WorkspaceState,
    type WorkspaceWaitOptions,
} from "./workspaces.js";
export {
    Template,
    type ImageSource,
    type TemplateBuildInfo,
    type TemplateBuildStatus,
    type TemplateCreateOptions,
    type TemplateInfo,
    type TemplateListOptions,
    type TemplateStatus,
    type TemplateUpdateOptions,
    type TemplateWaitOptions,
} from "./templates.js";
export {
    Command,
    Commands,
    type CommandAttachOptions,
    type CommandEvent,
    type CommandInfo,
    type CommandResult,
    type CommandRunOptions,
    type CommandSignal,
    type CommandStartOptions,
} from "./commands.js";
export {
    Files,
    type FileDestination,
    type FileDownloadOptions,
    type FileEntry,
    type FileEntryType,
    type FileListOptions,
    type FileSource,
    type FileTransferResult,
    type FileUploadOptions,
    type MakeDirResult,
} from "./files.js";
export {
    Exec,
    ExecSession,
    type ExecCallable,
    type ExecCallOptions,
    type ExecCommand,
    type ExecDuration,
    type ExecEvent,
    type ExecInfo,
    type ExecPtyOptions,
    type ExecResult,
    type ExecRunOptions,
    type ExecStartOptions,
    type ExecWaitOptions,
} from "./exec.js";
export type { ClientOptions, IdempotentCallOptions } from "./config.js";
export {
    DEFAULT_INSIGHTS_REGION,
    INSIGHTS_UNAVAILABLE,
    type GetMetricsOptions,
    type Metric,
} from "./metrics.js";
export {
    AuthenticationError,
    AuthError,
    BuildError,
    CommandTimeoutError,
    NotSupportedError,
    StateError,
    ConflictError,
    InvalidRequestError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    SandboxError,
    CommandError,
    SandboxTimeoutError,
    ServiceError,
    UnsupportedError,
    TooLargeError,
} from "./errors.js";
export {
    Agent,
    DEFAULT_SIZE,
    DEFAULT_TEMPLATE,
    Sandbox,
    SandboxPaginator,
    type AgentOptions,
    type AgentSandboxCreateOptions,
    type SandboxCreateOptions,
    type SandboxNetwork,
    type SandboxMount,
    type ForkResult,
    type SandboxListOptions,
    type SandboxTriggerOptions,
    type WaitOptions,
} from "./sandbox.js";
export type { ShellOptions } from "./shell.js";
export type {
    SandboxAgentInfo,
    SandboxAgentPermissionRule,
    SandboxAgentSkill,
    SandboxAgentTool,
    SandboxInfo,
    SandboxState,
} from "./types.js";
export { Sandbox as default } from "./sandbox.js";
