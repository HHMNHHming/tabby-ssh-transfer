import { NgModule } from '@angular/core'
import { CommonModule } from '@angular/common'
import { FormsModule } from '@angular/forms'
import { ConfigProvider, ToolbarButtonProvider } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { SshTransferConfigProvider } from './config'
import { TransferPanelComponent } from './panel.component'
import { TransferSettingsComponent, TransferSettingsTabProvider } from './settings'
import { TransferBootstrap } from './toolbar'

@NgModule({
    imports: [CommonModule, FormsModule],
    providers: [
        { provide: ConfigProvider, useClass: SshTransferConfigProvider, multi: true },
        { provide: ToolbarButtonProvider, useClass: TransferBootstrap, multi: true },
        { provide: SettingsTabProvider, useClass: TransferSettingsTabProvider, multi: true },
    ],
    declarations: [TransferPanelComponent, TransferSettingsComponent],
})
export default class SshTransferModule {}
