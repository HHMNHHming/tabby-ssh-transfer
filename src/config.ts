import { ConfigProvider } from 'tabby-core'

/**
 * What a left click on a file in the panel does.
 *   'single'  single click downloads immediately (default, historical behaviour)
 *   'double'  single click only selects the file; double click downloads
 *   'none'    left click never downloads; use the row context menu or multi-select
 */
export type FileClickMode = 'single' | 'double' | 'none'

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
            hosts: [] as string[],
        } as SshTransferConfig,
    }
    platformDefaults = {}
}
