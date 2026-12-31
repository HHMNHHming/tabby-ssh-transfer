// Minimal type declarations for modules that only exist inside the Tabby runtime.
// The real values are resolved at runtime via Tabby's NODE_PATH / cached modules, so the
// runtime DI tokens stay identical to the ones the app itself uses.

declare module 'tabby-core' {
    export class AppService {
        tabs: any[]
        activeTab: any
        tabOpened$: any
        tabsChanged$: any
        openNewTabRaw(params: any): any
        openNewTab(params: any): any
    }
    export class ConfigService {
        store: any
        changed$: any
        save(): Promise<void>
    }
    export class LogService {
        debug(...args: any[]): void
        info(...args: any[]): void
        warn(...args: any[]): void
        error(...args: any[]): void
    }
    export class ConfigProvider {
        defaults: any
        platformDefaults: any
    }
    export class ToolbarButtonProvider {
        provide(): any[]
    }
}

declare module 'tabby-ssh' {
    export class PasswordStorageService {
        loadPassword(profile: any, username?: string): Promise<string|null>
        loadPrivateKeyPassword(id: string): Promise<string|null>
    }
}

declare module 'tabby-settings' {
    export class SettingsTabComponent {}
    export class SettingsTabProvider {
        id: string
        icon: string
        title: string
        weight: number
        prioritized: boolean
        getComponentType(): any
    }
}
