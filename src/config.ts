import { ConfigProvider } from 'tabby-core'

/**
 * What a left click on a file in the panel does.
 *   'single'  single click downloads immediately (default, historical behaviour)
 *   'double'  single click only selects the file; double click downloads
 *   'none'    left click never downloads; use the row context menu or multi-select
 */
export type FileClickMode = 'single' | 'double' | 'none'

/**
 * Where a quick command is executed.
 *   'panel'     run through the transfer engine and show the output in a result dialog
 *   'terminal'  type the command into the current SSH terminal (output stays in the terminal)
 */
export type QuickCommandTarget = 'panel' | 'terminal'

/** One entry in the quick-command list shown in the panel header. */
export interface QuickCommand {
    /** Short label shown in the list. */
    name: string
    /** Shell command executed in the panel's current remote directory. */
    command: string
    /** Ask for confirmation before running. */
    confirm?: boolean
    /** Per-command timeout in milliseconds (default 60000, max 3600000). */
    timeoutMs?: number
}

/** Built-in quick commands. Users can edit or remove them in Settings; they are plain config defaults. */
export const DEFAULT_QUICK_COMMANDS: QuickCommand[] = [
    { name: '查看磁盘', command: 'df -h' },
    { name: '查看内存', command: 'free -h' },
    { name: '查看进程', command: 'ps aux --sort=-%cpu | head -20' },
    { name: '目录大小', command: 'du -sh * 2>/dev/null | sort -h' },
    { name: '查看端口', command: 'ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null' },
]

/**
 * Configuration for the SSH transfer panel.
 *
 * Stored under the top-level `sshTransfer` key of Tabby's config.yaml and
 * editable in Settings → SSH 快传.
 */
export interface SshTransferConfig {
    /** Master switch. When false the panel is not mounted on any tab. */
    enabled: boolean
    /**
     * Which SSH hosts get the panel. Entries can be:
     *   'host:port'  exact match (recommended)
     *   'host'       any port on that host
     *   '*'          every SSH host (also usable for plain SSH servers)
     * Empty array disables the panel everywhere. No host is enabled by
     * default; add the hosts you want in Settings → SSH 快传 or in config.yaml.
     */
    hosts: string[]
    /** Width of the docked panel in pixels. */
    width: number
    /** Whether the panel is pinned open. Toggled by the thumbtack button; when false it collapses to a slim handle. */
    pinned: boolean
    /** Resource chosen automatically when the terminal text does not reveal it. */
    defaultResource: string
    /** Local folder for downloads; '~' is expanded. */
    downloadDir: string
    /** How a left click on a file behaves: single click download, double click download, or no left-click download. */
    fileClickMode: FileClickMode
    /**
     * Remote directory to enter right after connecting. '~' (default) means the remote
     * user's home directory; '~/sub' and absolute paths are supported. Empty string
     * keeps whatever directory the remote shell starts in.
     */
    remoteStartPath: string
    /** Quick commands shown in the panel header. Built-in defaults plus any user commands. */
    quickCommands: QuickCommand[]
    /** Where quick commands run: inside the panel (result dialog) or in the current SSH terminal. */
    quickCommandTarget: QuickCommandTarget
    /**
     * Channel-level keepalive interval in seconds for the transfer panel's SSH
     * connection. When the shell channel is idle, the engine sends an empty line
     * every N seconds so a server-side OpenSSH `ChannelTimeout session=...` timer
     * stays reset. 0 disables the heartbeat; default 60 seconds.
     */
    channelKeepaliveInterval: number
}

export class SshTransferConfigProvider extends ConfigProvider {
    defaults = {
        sshTransfer: {
            enabled: true,
            width: 340,
            pinned: true,
            defaultResource: '2',
            downloadDir: '~/Downloads',
            fileClickMode: 'single' as FileClickMode,
            remoteStartPath: '~',
            quickCommands: DEFAULT_QUICK_COMMANDS.map(c => ({ ...c })) as QuickCommand[],
            quickCommandTarget: 'panel' as QuickCommandTarget,
            channelKeepaliveInterval: 60,
            hosts: [] as string[],
        } as SshTransferConfig,
    }
    platformDefaults = {}
}
