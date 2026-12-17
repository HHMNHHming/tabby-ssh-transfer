import { Injectable } from '@angular/core'
import { ToolbarButtonProvider } from 'tabby-core'
import { TransferMountService } from './mount.service'

/**
 * Tabby 启动时 CommandsService 会实例化所有 ToolbarButtonProvider，
 * 这里只用来确保 TransferMountService 被尽早创建（不提供工具栏按钮）。
 */
@Injectable()
export class TransferBootstrap extends ToolbarButtonProvider {
    constructor (mount: TransferMountService) {
        super()
    }

    provide (): any[] {
        return []
    }
}
