import { ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, Inject, NgZone, OnDestroy, OnInit, Output } from '@angular/core'
import { AppService, ConfigService, LogService } from 'tabby-core'
import { PasswordStorageService } from 'tabby-ssh'
import * as cp from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EngineClient, TransferResource } from './engine-client'
import { DEFAULT_QUICK_COMMANDS, QuickCommand } from './config'

interface Entry {
    type: string
    size: number
    mtime: number
    name: string
}

interface UploadFile {
    localPath: string
    relativePath: string
    size: number
}

interface PlannedUpload {
    localPath: string
    relPath: string
    remoteDir: string
    remoteName: string
    size: number
}

function shellQuote (s: any): string {
    return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

function errMsg (e: any): string {
    return e && e.message ? e.message : String(e)
}

function expandHome (p: string): string {
    if (!p) { return os.homedir() }
    if (p === '~') { return os.homedir() }
    if (p.startsWith('~/')) { return path.join(os.homedir(), p.slice(2)) }
    return p
}

function joinRemote (dir: string, name: string): string {
    if (!dir) { return name }
    if (dir === '/') { return '/' + name }
    return dir.replace(/\/+$/, '') + '/' + name
}

function uniqueLocalDir (dir: string, name: string): string {
    let cand = path.join(dir, name)
    for (let i = 1; fs.existsSync(cand); i++) {
        cand = path.join(dir, `${name} (${i})`)
    }
    return cand
}

@Component({
    selector: 'tabby-ssh-transfer-panel',
    template: `
    <div class="st-rail" *ngIf="!pinned" title="展开 SSH 快传（钉住面板）" (click)="togglePin()">
        <i class="fas fa-thumbtack"></i>
        <span class="st-rail-label">快传</span>
    </div>
    <div class="st-panel" *ngIf="pinned" [class.st-dragging]="dragging"
         (dragenter)="onDragEnter($event)" (dragover)="onDragOver($event)"
         (dragleave)="onDragLeave($event)" (drop)="onDrop($event)">
        <div class="st-head">
            <div class="st-title" [title]="'SSH 快传' + (connected ? (targeted ? ' · 容器' + (targetDepth > 1 ? '（' + targetDepth + ' 层）' : '') + (targetCommand ? '：' + targetCommand : '') : (direct ? ' · 直连 ' + hostLabel : (resource ? ' · 资源 ' + resource : ''))) : '')">
                <i class="fas fa-exchange-alt"></i> SSH 快传
                <span class="st-sub" *ngIf="connected && targeted" [title]="targetCommand">{{ targetDepth > 1 ? '容器 ×' + targetDepth : '容器' }}</span>
                <span class="st-sub" *ngIf="connected && !targeted && direct">直连 {{hostLabel}}</span>
                <span class="st-sub" *ngIf="connected && !targeted && !direct && resource">资源 {{resource}}</span>
            </div>
            <div class="st-actions">
                <button class="st-btn st-multi-btn" [class.st-multi-on]="multiSelect" title="多选文件下载" [disabled]="!connected || busy || switching" (click)="toggleMultiSelect()">多选</button>
                <button class="st-btn st-multi-btn" [title]="targeted ? '进入下一层（当前第 ' + targetDepth + ' 层），例如继续 ssh 到另一台主机或进入另一个容器' : '通过命令进入容器/Pod（支持 alias，例如 k2 exec -it pod -- bash）'" [disabled]="!connected || busy || switching || targetBusy" (click)="onTargetButton()">进入</button>
                <button class="st-btn st-multi-btn" *ngIf="targeted" [class.st-target-on]="true" [title]="targetDepth > 1 ? '返回上一层（当前第 ' + targetDepth + ' 层）' : '退出目标容器，返回登录机'" [disabled]="busy || switching || targetBusy" (click)="exitTarget()">返回</button>
                <button class="st-btn" *ngIf="!targeted" title="重新连接" [disabled]="busy || switching" (click)="reconnect()">
                    <i class="fas fa-plug"></i>
                </button>
                <button class="st-btn" title="上传本地文件" [disabled]="!connected || busy" (click)="pickUpload()">
                    <i class="fas fa-upload"></i>
                </button>
                <button class="st-btn" title="上传本地文件夹（含子文件夹）" [disabled]="!connected || busy" (click)="pickUploadFolder()">
                    <i class="fas fa-folder-open"></i>
                </button>
                <button class="st-btn" title="刷新" [disabled]="!connected || busy" (click)="refresh()">
                    <i class="fas fa-sync-alt" [class.fa-spin]="loading"></i>
                </button>
                <button class="st-btn st-quick-btn" [title]="quickTarget() === 'terminal' ? '快捷命令（在当前终端执行）' : '快捷命令（在当前目录执行）'" [disabled]="!canQuickCommand()" (click)="openQuickMenu()">
                    <i class="fas fa-bolt"></i>
                </button>
                <button class="st-btn st-pin-btn" title="取消钉住并收起面板" (click)="togglePin()">
                    <i class="fas fa-thumbtack"></i>
                </button>
            </div>
        </div>

        <div class="st-bar" *ngIf="resourceOptions.length">
            <select class="st-select" [disabled]="busy || switching || targeted" (change)="onResourceChange($event)">
                <option *ngIf="!resource" value="" [selected]="!resource">选择资源...</option>
                <option *ngFor="let r of resourceOptions; trackBy: trackByResource" [value]="r.index" [selected]="r.index === resource">{{r.index}} · {{r.name}} ({{r.ip}})</option>
            </select>
        </div>

        <div class="st-path">
            <button class="st-btn" title="上级目录" [disabled]="!connected || busy || cwd === '/'" (click)="goUp()">
                <i class="fas fa-level-up-alt"></i>
            </button>
            <button class="st-btn" title="主目录" [disabled]="!connected || busy" (click)="goHome()">
                <i class="fas fa-home"></i>
            </button>
            <input class="st-input" [disabled]="!connected" [value]="pathInput"
                   (input)="onPathInput($event)" (keydown.enter)="gotoPath()"
                   placeholder="远端路径，回车跳转" spellcheck="false">
        </div>

        <div class="st-list" (contextmenu)="onBlankContextMenu($event)">
            <div class="st-row st-up" *ngIf="connected && cwd && cwd !== '/' && !loading" (click)="goUp()"
                 (contextmenu)="$event.preventDefault(); $event.stopPropagation()">
                <i class="fas st-check" *ngIf="multiSelect"></i>
                <i class="fas fa-level-up-alt"></i><span class="st-name">..</span>
            </div>
            <div class="st-row" *ngFor="let e of entries" (click)="onEntryClick(e)"
                 (dblclick)="onEntryDoubleClick(e)"
                 (contextmenu)="onRowContextMenu($event, e)"
                 [class.st-selected]="multiSelect && isSelected(e)"
                 [class.st-active]="!multiSelect && activeName === e.name"
                 [title]="rowTitle(e)">
                <i class="fas st-check" *ngIf="multiSelect && e.type !== 'd'" [ngClass]="isSelected(e) ? 'fa-check-square' : 'fa-square'"></i>
                <i class="fas st-check" *ngIf="multiSelect && e.type === 'd'"></i>
                <i class="fas" [ngClass]="e.type === 'd' ? 'fa-folder' : 'fa-file'"></i>
                <span class="st-name">{{e.name}}</span>
                <span class="st-size">{{e.type === 'd' ? '' : formatSize(e.size)}}</span>
            </div>
            <div class="st-empty" *ngIf="!connected && !errorMessage">
                <i class="fas fa-spinner fa-spin"></i> 正在连接远端...
            </div>
            <div class="st-empty" *ngIf="loading">
                <i class="fas fa-spinner fa-spin"></i> 读取目录...
            </div>
            <div class="st-empty" *ngIf="connected && !loading && !entries.length">
                空目录
            </div>
        </div>

        <div class="st-selbar" *ngIf="multiSelect">
            <span class="st-selcount">已选 {{selected.size}} 项</span>
            <span class="st-selactions">
                <button class="st-text-btn" [disabled]="!connected || busy || !fileEntries.length" (click)="toggleSelectAll()">{{allSelected() ? '取消全选' : '全选'}}</button>
                <button class="st-text-btn st-primary" [disabled]="!connected || busy || !selected.size" (click)="downloadSelected()">下载所选</button>
                <button class="st-text-btn" [disabled]="busy" (click)="toggleMultiSelect()">退出多选</button>
            </span>
        </div>

        <div class="st-foot">
            <div class="st-progress" *ngIf="progress">
                <div class="st-progress-label">
                    {{progressLabel(progress.phase)}} <span *ngIf="progress.count && progress.count > 1">({{progress.index}}/{{progress.count}})</span> {{progress.name}}
                    <span *ngIf="progress.phase === 'upload' || progress.phase === 'download'">
                        <span *ngIf="progress.total">{{percent()}}% ({{formatSize(progress.bytes)}} / {{formatSize(progress.total)}})</span>
                        <span *ngIf="!progress.total">{{formatSize(progress.bytes)}}</span>
                    </span>
                    <span *ngIf="progress.phase !== 'upload' && progress.phase !== 'download' && progress.count">{{percent()}}%</span>
                    <span class="st-progress-actions" *ngIf="busy">
                        <button class="st-text-btn st-cancel-btn" [disabled]="cancelRequested" (click)="cancelTask()">{{cancelRequested ? '正在取消...' : '取消'}}</button>
                    </span>
                </div>
                <div class="st-progress-track">
                    <div class="st-progress-bar" [style.width.%]="percent()"></div>
                </div>
            </div>
            <div class="st-status" *ngIf="status === 'connecting'">
                <i class="fas fa-spinner fa-spin"></i> 正在连接并进入目标机...
            </div>
            <div class="st-status st-err" *ngIf="errorMessage">{{errorMessage}}</div>
            <div class="st-status st-err" *ngIf="opError">{{opError}}</div>
            <div class="st-status" *ngIf="lastMessage">{{lastMessage}}</div>
            <div class="st-hint" *ngIf="connected">
                {{clickHint()}} · 右键文件/文件夹有更多操作 · 拖拽本地文件或文件夹到此处上传到 {{cwd || '/'}} · 「多选」可批量下载<span *ngIf="targeted"> · 当前在容器中（点「返回」回到登录机）</span>
            </div>
            <div class="st-hint" *ngIf="status === 'error'">
                <button class="st-link" (click)="reconnect()">重试连接</button>
                可在 设置 → SSH 快传 里调整配置
            </div>
        </div>

        <div class="st-drop-hint" *ngIf="dragging">
            <div><i class="fas fa-cloud-upload-alt"></i><br>松开鼠标上传到 {{cwd || '/'}}</div>
        </div>
    </div>

    <!-- right-click menu -->
    <div class="st-menu-backdrop" *ngIf="contextMenu" (click)="closeContextMenu()" (contextmenu)="$event.preventDefault(); closeContextMenu()"></div>
    <div class="st-ctx" *ngIf="contextMenu" [style.left.px]="contextMenu.x" [style.top.px]="contextMenu.y" (click)="$event.stopPropagation()" (contextmenu)="$event.preventDefault()">
        <div class="st-ctx-title">{{contextMenu.entry ? contextMenu.entry.name : cwd}}</div>
        <ng-container *ngIf="contextMenu.entry as e">
            <button class="st-ctx-item" *ngIf="e.type !== 'd'" (click)="downloadFromMenu()"><i class="fas fa-download"></i> 下载</button>
            <button class="st-ctx-item" *ngIf="e.type !== 'd'" (click)="downloadCurrentFromMenu()" title="用于正在写入的文件：按点击时的长度下载，不校验 SHA-256 和大小"><i class="fas fa-download"></i> 下载当前内容（不校验）</button>
            <button class="st-ctx-item" *ngIf="e.type === 'd'" (click)="downloadFolderFromMenu()"><i class="fas fa-download"></i> 下载文件夹</button>
            <button class="st-ctx-item" (click)="openInputDialogFromMenu('newFile')"><i class="fas fa-file"></i> 新建文件…</button>
            <button class="st-ctx-item" (click)="openInputDialogFromMenu('newDir')"><i class="fas fa-folder-plus"></i> 新建文件夹…</button>
            <button class="st-ctx-item" title="F2" (click)="startRenameFromMenu()"><i class="fas fa-pen"></i> 重命名…</button>
            <button class="st-ctx-item" (click)="openCopyMoveFromMenu()"><i class="fas fa-clone"></i> 复制 / 移动…</button>
            <button class="st-ctx-item" (click)="copyPathFromMenu()"><i class="fas fa-copy"></i> 复制路径</button>
            <button class="st-ctx-item" (click)="openPermissionsFromMenu()"><i class="fas fa-key"></i> 权限…</button>
            <div class="st-ctx-sep"></div>
            <button class="st-ctx-item st-ctx-danger" title="Delete" (click)="deleteFromMenu()"><i class="fas fa-trash-alt"></i> 删除</button>
        </ng-container>
        <ng-container *ngIf="!contextMenu.entry">
            <button class="st-ctx-item" (click)="openInputDialogFromMenu('newFile')"><i class="fas fa-file"></i> 新建文件…</button>
            <button class="st-ctx-item" (click)="openInputDialogFromMenu('newDir')"><i class="fas fa-folder"></i> 新建文件夹…</button>
            <button class="st-ctx-item" (click)="copyPathFromMenu()"><i class="fas fa-copy"></i> 复制路径</button>
            <button class="st-ctx-item" (click)="openPermissionsFromMenu()"><i class="fas fa-key"></i> 权限…</button>
        </ng-container>
    </div>

    <!-- rename dialog -->
    <div class="st-modal-backdrop" *ngIf="renameTarget" (click)="cancelRename()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-pen"></i> 重命名{{renameTarget.type === 'd' ? '文件夹' : '文件'}}</div>
            <div class="st-dialog-file">当前名称：{{renameTarget.name}}</div>
            <input class="st-input st-rename-input" [value]="renameValue" (input)="onRenameInput($event)"
                   (keydown.enter)="commitRename()" (keydown.escape)="cancelRename()"
                   spellcheck="false" autocomplete="off" placeholder="输入新的名称">
            <div class="st-status st-err" *ngIf="renameError">{{renameError}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="renaming" (click)="cancelRename()">取消</button>
                <button class="st-btn st-primary" [disabled]="renaming || !renameValue.trim()" (click)="commitRename()">{{renaming ? '正在重命名...' : '重命名'}}</button>
            </div>
        </div>
    </div>

    <!-- create file / directory / copy-move dialog -->
    <div class="st-modal-backdrop" *ngIf="inputDialog" (click)="cancelInputDialog()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas" [ngClass]="inputDialog.mode === 'newDir' ? 'fa-folder-plus' : (inputDialog.mode === 'copyMove' ? 'fa-clone' : 'fa-file')"></i> {{inputDialog.title}}</div>
            <div class="st-dialog-file">{{inputDialog.hint}}</div>
            <div class="st-dialog-inputrow">
                <input class="st-input st-dialog-input" [value]="inputDialog.value" (input)="onInputDialogInput($event)"
                       (keydown.enter)="inputDialog.mode === 'copyMove' ? prepareCopyMove('copy') : submitInputDialog()"
                       (keydown.escape)="cancelInputDialog()"
                       spellcheck="false" autocomplete="off" [placeholder]="inputDialog.mode === 'copyMove' ? '目标目录（绝对路径）' : '输入名称'">
                <button class="st-btn" *ngIf="inputDialog.mode === 'copyMove'" [disabled]="inputDialog.busy || !connected || busy" (click)="openDirPicker()" title="浏览远端目录"><i class="fas fa-folder-open"></i> 浏览…</button>
            </div>
            <div class="st-status st-err" *ngIf="inputDialog.error">{{inputDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="inputDialog.busy" (click)="cancelInputDialog()">取消</button>
                <ng-container *ngIf="inputDialog.mode === 'copyMove'; else singleSubmit">
                    <button class="st-btn st-primary" [disabled]="inputDialog.busy || !inputDialog.value.trim()" (click)="prepareCopyMove('copy')">{{inputDialog.busy ? '处理中...' : '复制'}}</button>
                    <button class="st-btn st-primary" [disabled]="inputDialog.busy || !inputDialog.value.trim()" (click)="prepareCopyMove('move')">{{inputDialog.busy ? '处理中...' : '移动'}}</button>
                </ng-container>
                <ng-template #singleSubmit>
                    <button class="st-btn st-primary" [disabled]="inputDialog.busy || !inputDialog.value.trim()" (click)="submitInputDialog()">{{inputDialog.busy ? '处理中...' : '创建'}}</button>
                </ng-template>
            </div>
        </div>
    </div>

    <!-- delete confirmation dialog -->
    <div class="st-modal-backdrop" *ngIf="deleteDialog" (click)="cancelDelete()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title st-danger-text"><i class="fas fa-trash-alt"></i> 删除 {{deleteDialog.items.length}} 项</div>
            <div class="st-dialog-list">
                <div class="st-dialog-item" *ngFor="let it of deleteDialog.items">
                    <i class="fas" [ngClass]="it.type === 'd' ? 'fa-folder' : 'fa-file'"></i> {{it.name}}
                </div>
            </div>
            <div class="st-dialog-warn" *ngIf="deleteDialog.hasFolder"><i class="fas fa-exclamation-triangle"></i> 包含文件夹：文件夹及其中所有内容会被永久删除，无法恢复。</div>
            <div class="st-dialog-file">位置：{{cwd}}</div>
            <div class="st-status st-err" *ngIf="deleteDialog.error">{{deleteDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="deleteDialog.busy" (click)="cancelDelete()">取消</button>
                <button class="st-btn st-danger" [disabled]="deleteDialog.busy" (click)="confirmDelete()">{{deleteDialog.busy ? '正在删除...' : '删除'}}</button>
            </div>
        </div>
    </div>

    <!-- copy/move conflict dialog -->
    <div class="st-modal-backdrop" *ngIf="conflictDialog" (click)="cancelConflict()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-exclamation-triangle"></i> 目标已存在</div>
            <div class="st-dialog-file">目标目录：{{conflictDialog.destDir}}</div>
            <div class="st-dialog-file">以下 {{conflictDialog.conflicts.length}} 项已存在：</div>
            <div class="st-dialog-list">
                <div class="st-dialog-item" *ngFor="let n of conflictDialog.conflicts">{{n}}</div>
            </div>
            <div class="st-dialog-warn">覆盖会先删除目标目录中同名的文件/文件夹。</div>
            <div class="st-status st-err" *ngIf="conflictDialog.error">{{conflictDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="conflictDialog.busy" (click)="cancelConflict()">取消</button>
                <button class="st-btn" [disabled]="conflictDialog.busy || !conflictDialog.nonConflicts.length" (click)="resolveConflicts('skip')">跳过冲突项</button>
                <button class="st-btn st-danger" [disabled]="conflictDialog.busy" (click)="resolveConflicts('overwrite')">覆盖</button>
            </div>
        </div>
    </div>

    <!-- upload conflict dialog -->
    <div class="st-modal-backdrop" *ngIf="uploadConflictDialog" (click)="cancelUploadConflicts()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-exclamation-triangle"></i> 目标已存在</div>
            <div class="st-dialog-file">目标目录：{{uploadConflictDialog.destDir}}</div>
            <div class="st-dialog-file">以下 {{uploadConflictDialog.conflicts.length}} 个文件已存在：</div>
            <div class="st-dialog-list">
                <div class="st-dialog-item" *ngFor="let c of uploadConflictDialog.conflicts">{{c.remoteName}}（{{formatSize(c.size)}}）</div>
            </div>
            <div class="st-dialog-warn">覆盖会替换目标位置中同名的文件。</div>
            <div class="st-status st-err" *ngIf="uploadConflictDialog.error">{{uploadConflictDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="uploadConflictDialog.busy" (click)="cancelUploadConflicts()">取消</button>
                <button class="st-btn" [disabled]="uploadConflictDialog.busy || !uploadConflictDialog.nonConflicts.length" (click)="resolveUploadConflicts('skip')">跳过冲突</button>
                <button class="st-btn" [disabled]="uploadConflictDialog.busy" (click)="resolveUploadConflicts('rename')">自动重命名</button>
                <button class="st-btn st-danger" [disabled]="uploadConflictDialog.busy" (click)="resolveUploadConflicts('overwrite')">覆盖</button>
            </div>
        </div>
    </div>

    <!-- remote directory picker -->
    <div class="st-modal-backdrop" *ngIf="dirPicker" (click)="cancelDirPicker()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-folder-open"></i> 选择目标目录</div>
            <div class="st-path">
                <button class="st-btn" [disabled]="dirPicker.loading || dirPicker.path === '/'" (click)="dirPickerUp()" title="上级目录"><i class="fas fa-level-up-alt"></i></button>
                <input class="st-input" [value]="dirPicker.path" readonly spellcheck="false">
            </div>
            <div class="st-dialog-list st-dir-list">
                <div class="st-dialog-item" *ngIf="dirPicker.loading"><i class="fas fa-spinner fa-spin"></i> 读取中...</div>
                <div class="st-dialog-item st-dir-item" *ngFor="let d of dirPicker.entries" (click)="dirPickerEnter(d.name)" title="进入目录"><i class="fas fa-folder"></i> {{d.name}}</div>
                <div class="st-dialog-item" *ngIf="!dirPicker.loading && !dirPicker.entries.length">（没有子目录）</div>
            </div>
            <div class="st-status st-err" *ngIf="dirPicker.error">{{dirPicker.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" (click)="cancelDirPicker()">取消</button>
                <button class="st-btn st-primary" [disabled]="dirPicker.loading" (click)="chooseDirPicker()">选择当前目录</button>
            </div>
        </div>
    </div>

    <!-- permissions dialog -->
    <div class="st-modal-backdrop" *ngIf="permDialog" (click)="cancelPermissions()">
        <div class="st-dialog st-dialog-wide" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-key"></i> 权限 <span class="st-dialog-count">（{{permDialog.targets.length}} 项）</span></div>
            <div class="st-dialog-list st-dialog-targets">
                <div class="st-dialog-item" *ngFor="let t of permDialog.targets"><i class="fas" [ngClass]="t.isDir ? 'fa-folder' : 'fa-file'"></i> {{t.name}}</div>
            </div>
            <div class="st-perm-row">
                <span class="st-perm-label">权限</span>
                <input class="st-input st-octal-input" [value]="permDialog.octal" (input)="onPermOctalInput($event)" spellcheck="false" autocomplete="off" title="八进制权限（3–4 位，例如 755、4755）">
                <span class="st-dialog-file">3–4 位八进制（如 755、4755）</span>
            </div>
            <table class="st-perm-grid">
                <tr>
                    <th></th>
                    <th *ngFor="let b of permBits">{{b.label}}</th>
                </tr>
                <tr *ngFor="let c of permClasses">
                    <th>{{c.label}}</th>
                    <td *ngFor="let b of permBits">
                        <input type="checkbox" [checked]="permHas(c.key, b.bit)" [disabled]="permDialog.busy" (change)="permToggle(c.key, b.bit, $event)">
                    </td>
                </tr>
            </table>
            <div class="st-perm-specials">
                <label class="st-perm-check" *ngFor="let sp of permSpecials"><input type="checkbox" [checked]="permHasSpecial(sp.key)" [disabled]="permDialog.busy" (change)="permToggleSpecial(sp.key, $event)"> {{sp.label}}</label>
            </div>
            <label class="st-perm-check" *ngIf="permDialog.hasFolder">
                <input type="checkbox" [checked]="permDialog.recursive" [disabled]="permDialog.busy" (change)="onPermRecursive($event)"> 递归应用到文件夹内的所有内容
            </label>
            <ng-container *ngIf="permDialog.showOwner; else ownerHint">
                <div class="st-perm-row">
                    <span class="st-perm-label">所有者</span>
                    <input class="st-input" list="st-users-list" [value]="permDialog.owner" [disabled]="permDialog.busy" (input)="onPermOwnerInput($event)" spellcheck="false" autocomplete="off">
                    <span class="st-perm-label st-perm-group">属组</span>
                    <input class="st-input" list="st-groups-list" [value]="permDialog.group" [disabled]="permDialog.busy" (input)="onPermGroupInput($event)" spellcheck="false" autocomplete="off">
                </div>
                <datalist id="st-users-list"><option *ngFor="let u of permDialog.users" [value]="u"></option></datalist>
                <datalist id="st-groups-list"><option *ngFor="let g of permDialog.groups" [value]="g"></option></datalist>
            </ng-container>
            <ng-template #ownerHint>
                <div class="st-dialog-file">当前远端账号不是 root，所有者/属组不可修改。</div>
            </ng-template>
            <div class="st-status st-err" *ngIf="permDialog.error">{{permDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="permDialog.busy" (click)="cancelPermissions()">取消</button>
                <button class="st-btn st-primary" [disabled]="permDialog.busy" (click)="applyPermissions()">{{permDialog.busy ? '正在应用...' : '应用'}}</button>
            </div>
        </div>
    </div>
    <!-- enter target container / pod -->
    <div class="st-modal-backdrop" *ngIf="targetDialogOpen" (click)="cancelTargetDialog()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-cube"></i> {{ targeted ? '进入下一层目标' : '进入目标容器' }}</div>
            <div class="st-dialog-file">{{ targeted ? '在当前目标环境（第 ' + targetDepth + ' 层）中执行命令，继续进入下一层（例如 ssh 到另一台主机）。' : '在登录机 ' + hostLabel + ' 上执行命令进入容器/Pod。' }}支持 alias，例如 k2 exec -it pod -- bash。命令只保存在本面板内存中，不会写入配置。</div>
            <div class="st-dialog-inputrow">
                <input class="st-input st-dialog-input st-target-input" [value]="targetInput" [disabled]="targetBusy"
                       (input)="onTargetInput($event)" (keydown.enter)="confirmTarget()"
                       placeholder="例如：k2 exec -it pod_name -- bash" spellcheck="false" autocomplete="off">
            </div>
            <div class="st-status st-err" *ngIf="targetError">{{targetError}}</div>
            <div class="st-dialog-warn"><i class="fas fa-exclamation-triangle"></i> 支持多层：点「返回」只退一层；在目标环境中可再次点「进入」继续进入下一层。若命令出现密码、passphrase 或 yes/no 确认提示，会弹窗让你输入。文件浏览和上传/下载都在当前层进行；目标意外退出时面板停在错误状态，不会自动回到登录机。</div>
            <div class="st-dialog-actions">
                <button class="st-btn" [disabled]="targetBusy" (click)="cancelTargetDialog()">取消</button>
                <button class="st-btn st-primary" [disabled]="targetBusy || !targetInput.trim()" (click)="confirmTarget()">{{targetBusy ? '正在进入...' : '进入'}}</button>
            </div>
        </div>
    </div>

    <!-- password / confirmation prompt shown by an entry command -->
    <div class="st-modal-backdrop" *ngIf="targetPromptDialog" (click)="cancelTargetPrompt()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-key"></i> {{ targetPromptDialog.secret ? '需要输入密码' : '需要确认' }}</div>
            <div class="st-dialog-file st-target-prompt-text">{{ targetPromptDialog.prompt }}</div>
            <div class="st-dialog-file">进入目标的命令正在等待交互输入。输入内容只用于本次登录，不会保存。</div>
            <div class="st-dialog-inputrow">
                <input class="st-input st-dialog-input st-target-prompt-input" [type]="targetPromptDialog.secret ? 'password' : 'text'" [value]="targetPromptDialog.input" [disabled]="targetPromptDialog.busy"
                       (input)="onTargetPromptInput($event)" (keydown.enter)="submitTargetPrompt()"
                       placeholder="{{ targetPromptDialog.secret ? '请输入密码' : '请输入确认内容' }}" spellcheck="false" autocomplete="off">
            </div>
            <div class="st-status st-err" *ngIf="targetPromptDialog.error">{{targetPromptDialog.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" (click)="cancelTargetPrompt()">取消</button>
                <button class="st-btn st-primary" [disabled]="targetPromptDialog.busy" (click)="submitTargetPrompt()">{{targetPromptDialog.busy ? '正在提交...' : '确定'}}</button>
            </div>
        </div>
    </div>

    <!-- quick commands -->
    <div class="st-modal-backdrop" *ngIf="quickMenuOpen" (click)="closeQuickMenu()">
        <div class="st-dialog st-dialog-wide" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-bolt"></i> 快捷命令 <span class="st-dialog-count">（{{quickCommands().length}} 条）</span></div>
            <div class="st-dialog-file" *ngIf="quickTarget() === 'terminal'">将在当前 SSH 终端执行（命令直接输入到终端，输出留在终端）；可在 设置 → SSH 快传 编辑命令</div>
            <div class="st-dialog-file" *ngIf="quickTarget() !== 'terminal'">在当前目录 {{cwd || '/'}} 执行；可在 设置 → SSH 快传 编辑命令</div>
            <div class="st-quick-list">
                <button class="st-quick-item" *ngFor="let q of quickCommands(); trackBy: trackByQuick" (click)="runQuickCommand(q)" [title]="q.command">
                    <span class="st-quick-name"><i class="fas fa-terminal"></i> {{q.name}}</span>
                    <code class="st-quick-cmd">{{q.command}}</code>
                </button>
                <div class="st-dialog-item" *ngIf="!quickCommands().length">还没有快捷命令，请到 设置 → SSH 快传 添加。</div>
            </div>
            <div class="st-dialog-actions">
                <button class="st-btn" (click)="closeQuickMenu()">关闭</button>
            </div>
        </div>
    </div>

    <!-- quick command confirmation -->
    <div class="st-modal-backdrop" *ngIf="quickConfirm" (click)="cancelQuickConfirm()">
        <div class="st-dialog" (click)="$event.stopPropagation()">
            <div class="st-dialog-title"><i class="fas fa-bolt"></i> 确认执行快捷命令</div>
            <div class="st-dialog-file">名称：{{quickConfirm.name}}</div>
            <pre class="st-quick-preview">{{quickConfirm.command}}</pre>
            <div class="st-dialog-file" *ngIf="quickTarget() !== 'terminal'">位置：{{cwd || '/'}}</div>
            <div class="st-dialog-file" *ngIf="quickTarget() === 'terminal'">位置：当前 SSH 终端（终端当前目录）</div>
            <div class="st-dialog-actions">
                <button class="st-btn" (click)="cancelQuickConfirm()">取消</button>
                <button class="st-btn st-primary" (click)="confirmQuickCommand()">执行</button>
            </div>
        </div>
    </div>

    <!-- quick command output -->
    <div class="st-modal-backdrop" *ngIf="quickResult" (click)="closeQuickResult()">
        <div class="st-dialog st-dialog-wide" (click)="$event.stopPropagation()">
            <div class="st-dialog-title">
                <i class="fas fa-terminal"></i> {{quickResult.name}}
                <span class="st-dialog-count" *ngIf="quickResult.exitCode !== null">（退出码 {{quickResult.exitCode}}）</span>
                <span class="st-dialog-count">（{{quickResult.seconds.toFixed(1)}}s）</span>
            </div>
            <div class="st-dialog-file">命令：{{quickResult.command}}</div>
            <div class="st-dialog-file">位置：{{quickResult.cwd}}</div>
            <pre class="st-quick-output">{{quickResult.output || '（无输出）'}}</pre>
            <div class="st-dialog-warn" *ngIf="quickResult.truncated">输出过长，已截断（最多显示 256 KB）。</div>
            <div class="st-status st-err" *ngIf="quickResult.error">{{quickResult.error}}</div>
            <div class="st-dialog-actions">
                <button class="st-btn" (click)="copyQuickOutput()"><i class="fas fa-copy"></i> 复制输出</button>
                <button class="st-btn st-primary" (click)="closeQuickResult()">关闭</button>
            </div>
        </div>
    </div>
    `,
    styles: [`
        :host { display: block; height: 100%; min-height: 0; }
        .st-panel {
            display: flex; flex-direction: column; height: 100%; min-height: 0; box-sizing: border-box;
            background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            font-size: 12px; overflow: hidden; position: relative;
        }
        .st-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px 4px; gap: 6px; }
        .st-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .st-sub { font-weight: 400; opacity: .7; font-size: 11px; margin-left: 4px; }
        .st-actions { display: flex; gap: 2px; flex: none; align-items: center; }
        .st-pin-btn { color: var(--theme-primary, #3b82f6); }
        .st-rail {
            display: flex; flex-direction: column; align-items: center; gap: 8px;
            height: 100%; min-height: 0; box-sizing: border-box; padding-top: 10px;
            background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            cursor: pointer; font-size: 11px; user-select: none;
        }
        .st-rail:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-rail i { font-size: 13px; color: var(--theme-primary, #3b82f6); }
        .st-rail-label { writing-mode: vertical-rl; letter-spacing: 2px; opacity: .75; }
        .st-btn {
            background: transparent; border: 1px solid transparent; color: inherit; border-radius: 4px;
            padding: 4px 6px; cursor: pointer; font-size: 12px; line-height: 1;
        }
        .st-btn:hover:not(:disabled) { background: var(--theme-bg-more-2, #3a3d41); }
        .st-btn:disabled { opacity: .4; cursor: default; }
        .st-multi-btn { font-size: 11px; padding: 4px 6px; white-space: nowrap; }
        .st-multi-on { background: var(--theme-primary, #3b82f6); color: var(--theme-primary-fg, #fff); }
        .st-multi-on:hover:not(:disabled) { background: var(--theme-primary, #3b82f6); opacity: .9; }
        .st-target-on { background: var(--theme-bg-more-2, #3a3d41); color: var(--theme-primary, #3b82f6); box-shadow: inset 0 0 0 1px var(--theme-primary, #3b82f6); }
        .st-text-btn {
            background: transparent; border: 1px solid transparent; color: inherit; border-radius: 4px;
            padding: 3px 6px; cursor: pointer; font-size: 11px; line-height: 1.2; white-space: nowrap;
        }
        .st-text-btn:hover:not(:disabled) { background: var(--theme-bg-more-2, #3a3d41); }
        .st-text-btn:disabled { opacity: .4; cursor: default; }
        .st-text-btn.st-primary { color: var(--theme-primary, #3b82f6); }
        .st-bar { padding: 0 10px 6px; }
        .st-select {
            width: 100%; background: var(--theme-bg-more, #2a2c2e); color: inherit;
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 4px;
            padding: 4px 6px; font-size: 12px; outline: none;
        }
        .st-path { display: flex; gap: 4px; padding: 0 10px 6px; align-items: center; }
        .st-input {
            flex: 1; min-width: 0; background: var(--theme-bg-more, #2a2c2e); color: inherit;
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 4px;
            padding: 4px 6px; font-size: 12px; font-family: inherit; outline: none;
        }
        .st-input:focus { border-color: var(--theme-primary, #3b82f6); }
        .st-list { flex: 1; min-height: 0; overflow: auto; padding: 0 4px 4px; }
        .st-row { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
        .st-row:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-row.st-selected { background: color-mix(in srgb, var(--theme-primary, #3b82f6) 24%, transparent); }
        .st-row.st-active { background: color-mix(in srgb, var(--theme-primary, #3b82f6) 18%, transparent); }
        .st-row i { flex: none; width: 14px; text-align: center; color: var(--theme-secondary, #9aa0a6); }
        .st-row i.st-check { color: var(--theme-secondary, #9aa0a6); opacity: .75; }
        .st-row.st-selected i.st-check { color: var(--theme-primary, #3b82f6); opacity: 1; }
        .st-row i.fa-folder { color: var(--theme-primary, #3b82f6); }
        .st-selbar {
            display: flex; align-items: center; justify-content: space-between; gap: 6px;
            padding: 5px 10px; border-top: 1px solid var(--theme-bg-more-2, #3a3d41);
            background: var(--theme-bg-more, #2a2c2e); font-size: 11px;
        }
        .st-selcount { opacity: .85; white-space: nowrap; }
        .st-selactions { display: flex; gap: 2px; flex: none; }
        .st-name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .st-size { flex: none; opacity: .6; font-size: 11px; }
        .st-empty { padding: 16px 8px; text-align: center; opacity: .6; }
        .st-up { opacity: .8; }
        .st-foot { border-top: 1px solid var(--theme-bg-more-2, #3a3d41); padding: 6px 10px 8px; font-size: 11px; }
        .st-status { min-height: 15px; word-break: break-all; opacity: .85; }
        .st-err { color: var(--theme-danger-less, #ff6b6b); opacity: 1; }
        .st-hint { opacity: .55; line-height: 1.4; margin-top: 4px; word-break: break-all; }
        .st-link { background: none; border: none; color: var(--theme-primary, #3b82f6); cursor: pointer; padding: 0 2px; font-size: 11px; text-decoration: underline; }
        .st-progress { margin-bottom: 4px; }
        .st-progress-label { margin-bottom: 3px; word-break: break-all; opacity: .9; }
        .st-progress-track { height: 4px; background: var(--theme-bg-more-2, #3a3d41); border-radius: 2px; overflow: hidden; }
        .st-progress-bar { height: 100%; background: var(--theme-primary, #3b82f6); transition: width .15s; }
        .st-drop-hint {
            position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center;
            padding: 16px; background: rgba(0, 0, 0, .65); border: 2px dashed var(--theme-primary, #3b82f6);
            border-radius: 6px; z-index: 5; font-size: 13px; pointer-events: none;
        }
        .st-menu-backdrop { position: fixed; inset: 0; z-index: 2000; }
        .st-ctx {
            position: fixed; z-index: 2001; min-width: 160px; max-width: 260px; box-sizing: border-box;
            padding: 4px; background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            box-shadow: 0 6px 20px rgba(0, 0, 0, .35); font-size: 12px;
        }
        .st-ctx-title { padding: 4px 8px 5px; font-size: 11px; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .st-ctx-item {
            display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box;
            background: transparent; border: none; color: inherit; text-align: left;
            padding: 6px 8px; border-radius: 4px; cursor: pointer; font-size: 12px; font-family: inherit;
        }
        .st-ctx-item:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-ctx-item i { width: 14px; text-align: center; color: var(--theme-secondary, #9aa0a6); }
        .st-modal-backdrop {
            position: fixed; inset: 0; z-index: 2002; background: rgba(0, 0, 0, .45);
            display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box;
        }
        .st-dialog {
            width: min(380px, 100%); box-sizing: border-box; display: flex; flex-direction: column; gap: 10px;
            padding: 14px; background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 8px;
            box-shadow: 0 12px 36px rgba(0, 0, 0, .5); font-size: 12px;
        }
        .st-dialog-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; }
        .st-dialog-title i { color: var(--theme-primary, #3b82f6); }
        .st-dialog-file { font-size: 11px; opacity: .65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .st-rename-input { width: 100%; box-sizing: border-box; }
        .st-dialog-actions { display: flex; justify-content: flex-end; gap: 6px; }
        .st-dialog-actions .st-btn { padding: 5px 12px; border-color: var(--theme-bg-more-2, #3a3d41); }
        .st-dialog-actions .st-btn.st-primary {
            background: var(--theme-primary, #3b82f6); color: var(--theme-primary-fg, #fff); border-color: transparent;
        }
        .st-dialog-actions .st-btn.st-primary:hover:not(:disabled) { background: var(--theme-primary, #3b82f6); opacity: .9; }
        .st-ctx-sep { height: 1px; margin: 4px 6px; background: var(--theme-bg-more-2, #3a3d41); }
        .st-ctx-danger, .st-ctx-danger i { color: var(--theme-danger-less, #ff6b6b); }
        .st-danger { color: var(--theme-danger-less, #ff6b6b); }
        .st-dialog-actions .st-btn.st-danger {
            background: var(--theme-danger-less, #ff6b6b); color: #fff; border-color: transparent;
        }
        .st-dialog-actions .st-btn.st-danger:hover:not(:disabled) { background: var(--theme-danger-less, #ff6b6b); opacity: .9; }
        .st-danger-text, .st-danger-text i { color: var(--theme-danger-less, #ff6b6b); }
        .st-dialog-wide { width: min(460px, 100%); }
        .st-dialog-count { font-weight: 400; opacity: .65; font-size: 11px; }
        .st-dialog-list {
            max-height: 130px; overflow: auto; border: 1px solid var(--theme-bg-more-2, #3a3d41);
            border-radius: 4px; padding: 4px 6px; background: var(--theme-bg-more, #2a2c2e);
        }
        .st-dialog-item {
            display: flex; align-items: center; gap: 6px; padding: 2px 0; font-size: 11px;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .st-dialog-item i { color: var(--theme-secondary, #9aa0a6); width: 12px; text-align: center; }
        .st-dialog-warn { font-size: 11px; color: #f0b429; line-height: 1.4; display: flex; gap: 6px; align-items: flex-start; }
        .st-dialog-warn i { margin-top: 2px; }
        .st-dialog-input { width: 100%; box-sizing: border-box; }
        .st-perm-row { display: flex; gap: 6px; align-items: center; }
        .st-perm-label { font-size: 11px; opacity: .8; flex: none; }
        .st-perm-group { margin-left: 6px; }
        .st-octal-input { width: 80px; flex: none; font-family: 'Source Code Pro', monospace; }
        .st-perm-grid { border-collapse: collapse; width: 100%; }
        .st-perm-grid th { font-weight: 400; font-size: 11px; opacity: .75; text-align: center; padding: 2px; }
        .st-perm-grid td { text-align: center; padding: 2px; }
        .st-perm-check { display: flex; align-items: center; gap: 6px; font-size: 11px; opacity: .85; }
        .st-perm-check input { margin: 0; }
        .st-progress-actions { float: right; }
        .st-cancel-btn { color: var(--theme-primary, #3b82f6); }
        .st-dialog-inputrow { display: flex; gap: 6px; align-items: center; }
        .st-dialog-inputrow .st-dialog-input { flex: 1; min-width: 0; width: auto; }
        .st-dir-list { max-height: 220px; }
        .st-dir-item { cursor: pointer; }
        .st-dir-item:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-perm-specials { display: flex; gap: 14px; flex-wrap: wrap; }
        .st-quick-list { max-height: 320px; overflow: auto; display: flex; flex-direction: column; gap: 4px; }
        .st-quick-item {
            display: flex; flex-direction: column; align-items: stretch; gap: 2px; text-align: left;
            padding: 6px 8px; border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            background: var(--theme-bg-more, #2a2c2e); color: var(--theme-fg, #e5e5e5); cursor: pointer;
            font-family: inherit; font-size: 12px;
        }
        .st-quick-item:hover:not(:disabled) { border-color: var(--theme-primary, #3b82f6); }
        .st-quick-name { font-size: 12px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
        .st-quick-name i { color: var(--theme-primary, #3b82f6); }
        .st-quick-cmd {
            font-size: 11px; opacity: .65; white-space: pre-wrap; word-break: break-all;
            font-family: 'Source Code Pro', ui-monospace, monospace;
        }
        .st-quick-preview {
            margin: 0; padding: 8px 10px; background: var(--theme-bg, #1d1f21);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            font-family: 'Source Code Pro', ui-monospace, monospace; font-size: 11px;
            white-space: pre-wrap; word-break: break-all; max-height: 160px; overflow: auto;
        }
        .st-quick-output {
            margin: 0; padding: 8px 10px; background: var(--theme-bg, #1d1f21);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            font-family: 'Source Code Pro', ui-monospace, monospace; font-size: 11px; line-height: 1.5;
            white-space: pre-wrap; word-break: break-all; max-height: 45vh; overflow: auto;
        }
    `],
})
export class TransferPanelComponent implements OnInit, OnDestroy {
    pane: any = null
    tab: any = null

    @Output() pinnedChange = new EventEmitter<boolean>()

    /** Whether the panel is docked open. Toggled by the thumbtack button. */
    pinned = true

    status: 'connecting' | 'ready' | 'error' = 'connecting'
    connected = false
    switching = false
    direct = false
    hostLabel = ''
    errorMessage = ''
    opError = ''
    lastMessage = ''

    resources: TransferResource[] = []
    resource = ''
    cwd = ''
    pathInput = ''
    entries: Entry[] = []
    loading = false
    busy = false
    /** True once the user asks to cancel the running task; the task loop stops at the next item. */
    cancelRequested = false
    dragging = false
    multiSelect = false
    selected = new Set<string>()
    /** File highlighted by a single left click in double-click / right-click-only modes. */
    activeName: string | null = null
    /** Session entered by a user-supplied command (e.g. kubectl exec); memory-only, never persisted. */
    targeted = false
    targetCommand = ''
    targetDepth = 0
    targetCwdStack: string[] = []
    targetDialogOpen = false
    targetInput = ''
    targetError = ''
    targetBusy = false
    /** Password / confirmation prompt emitted by the entry command (e.g. ssh password). */
    targetPromptDialog: { prompt: string, secret: boolean, input: string, error: string, busy: boolean } | null = null
    progress: { phase: string, name: string, bytes: number, total: number, index?: number, count?: number } | null = null

    /** Right-click menu state: entry set for a row, null when the empty area (current folder) was clicked. */
    contextMenu: { x: number, y: number, entry: Entry | null } | null = null
    /** Entry being renamed; non-null while the rename dialog is open. */
    renameTarget: Entry | null = null
    renameValue = ''
    renameError = ''
    renaming = false

    /** Prompt dialog for new file/new folder/copy-move destination. */
    inputDialog: {
        mode: 'newFile' | 'newDir' | 'copyMove'
        title: string
        hint: string
        value: string
        error: string
        busy: boolean
        sources: string[]
    } | null = null
    /** Delete confirmation dialog. */
    deleteDialog: { items: Entry[], hasFolder: boolean, error: string, busy: boolean } | null = null
    /** Copy/move conflict dialog. */
    conflictDialog: {
        op: 'copy' | 'move'
        destDir: string
        sources: string[]
        conflicts: string[]
        nonConflicts: string[]
        busy: boolean
        error: string
    } | null = null
    /** Permissions dialog. */
    permDialog: {
        targets: { name: string, path: string, isDir: boolean }[]
        hasFolder: boolean
        mode: number
        octal: string
        recursive: boolean
        owner: string
        group: string
        showOwner: boolean
        users: string[]
        groups: string[]
        busy: boolean
        error: string
    } | null = null
    /** Upload conflict dialog (files that already exist at the destination). */
    uploadConflictDialog: {
        destDir: string
        items: PlannedUpload[]
        conflicts: PlannedUpload[]
        nonConflicts: PlannedUpload[]
        folders: string[]
        dirs: string[]
        skipped: number
        singleName: string
        busy: boolean
        error: string
    } | null = null
    /** Remote directory picker for the copy/move destination. */
    dirPicker: { path: string, entries: { name: string }[], loading: boolean, error: string } | null = null
    /** Quick command picker modal. */
    quickMenuOpen = false
    /** Confirmation prompt for a quick command marked confirm:true. */
    quickConfirm: { name: string, command: string, timeoutMs?: number } | null = null
    /** Output of the last quick command, shown in a modal. */
    quickResult: {
        name: string
        command: string
        cwd: string
        output: string
        error: string
        exitCode: number | null
        seconds: number
        truncated: boolean
    } | null = null
    readonly permClasses = [{ key: 'u', label: '所有者' }, { key: 'g', label: '所属组' }, { key: 'o', label: '其他用户' }]
    readonly permBits = [{ bit: 4, label: '读' }, { bit: 2, label: '写' }, { bit: 1, label: '执行' }]
    readonly permSpecials = [{ key: 's', bit: 0o4000, label: 'Setuid' }, { key: 'g', bit: 0o2000, label: 'Setgid' }, { key: 't', bit: 0o1000, label: 'Sticky' }]

    private engine: EngineClient | null = null
    private pollTimer: any = null
    private connectTimer: any = null
    private destroyed = false
    private wantResource = ''
    private startSeq = 0
    private uploadInput: HTMLInputElement | null = null
    private folderInput: HTMLInputElement | null = null
    private configSub: any = null

    constructor (
        @Inject(AppService) private app: AppService,
        @Inject(ConfigService) private config: ConfigService,
        @Inject(LogService) private log: LogService,
        @Inject(NgZone) private zone: NgZone,
        @Inject(ChangeDetectorRef) private cdr: ChangeDetectorRef,
        @Inject(PasswordStorageService) private passwordStorage: PasswordStorageService,
        @Inject(ElementRef) private host: ElementRef,
    ) {}

    ngOnInit (): void {
        this.pinned = this.cfg().pinned !== false
        this.configSub = this.config.changed$?.subscribe?.(() => {
            const p = this.cfg().pinned !== false
            let changed = false
            if (p !== this.pinned) {
                this.pinned = p
                changed = true
            }
            if (this.activeName && this.fileClickMode() === 'single') {
                this.activeName = null
                changed = true
            }
            if (changed) { this.zone.run(() => this.sync()) }
        })
        this.resource = this.cfg().defaultResource || ''
        this.wantResource = this.resource
        void this.start()
        this.pollTimer = setInterval(() => this.pollTerminal(), 1500)
    }

    ngOnDestroy (): void {
        this.destroyed = true
        if (this.pollTimer) { clearInterval(this.pollTimer) }
        try { this.configSub?.unsubscribe?.() } catch { /* ignore */ }
        this.stopEngine()
    }

    cfg (): any {
        return this.config.store?.sshTransfer || {}
    }

    get resourceOptions (): TransferResource[] {
        if (this.resources.length) { return this.resources }
        return []
    }

    /** 供挂载服务在会话变化时调用 */
    restart (): void {
        this.reconnect(true)
    }

    /** 图钉按钮：钉住/收起右侧面板；状态存入 sshTransfer.pinned，连接保持不断开。 */
    togglePin (): void {
        this.pinned = !this.pinned
        this.contextMenu = null
        const store = this.config.store?.sshTransfer
        if (store) {
            store.pinned = this.pinned
            try { this.config.save?.() } catch { /* ignore */ }
        }
        this.pinnedChange.emit(this.pinned)
        this.sync()
    }

    sync (): void {
        try { this.cdr.detectChanges() } catch { /* view may be destroyed */ }
    }

    private async start (): Promise<void> {
        const seq = ++this.startSeq
        this.stopEngine()
        this.connected = false
        this.status = 'connecting'
        this.errorMessage = ''
        this.opError = ''
        this.lastMessage = ''
        this.entries = []
        this.progress = null
        this.resources = []
        this.multiSelect = false
        this.selected.clear()
        this.activeName = null
        this.contextMenu = null
        this.renameTarget = null
        this.renameValue = ''
        this.renameError = ''
        this.renaming = false
        this.inputDialog = null
        this.deleteDialog = null
        this.conflictDialog = null
        this.permDialog = null
        this.uploadConflictDialog = null
        this.dirPicker = null
        this.quickMenuOpen = false
        this.quickConfirm = null
        this.quickResult = null
        this.targeted = false
        this.targetCommand = ''
        this.targetDepth = 0
        this.targetCwdStack = []
        this.targetDialogOpen = false
        this.targetError = ''
        this.targetBusy = false
        this.targetPromptDialog = null
        this.busy = false
        this.cancelRequested = false
        this.cwd = ''
        this.pathInput = ''
        this.loading = false
        this.direct = false
        this.hostLabel = ''

        const tabOpts = this.tab?.profile?.options || this.pane?.profile?.options || {}
        // Prefer the live profile from ConfigService: a restored/recovered SSH tab may hold an
        // older snapshot of its profile (e.g. a stale password) that no longer matches config.yaml.
        const profileId = this.tab?.profile?.id || this.pane?.profile?.id
        const allProfiles: any[] = (this.config.store as any)?.profiles || []
        const liveProfile = allProfiles.find((p: any) => p && profileId && p.id === profileId) ||
            allProfiles.find((p: any) => {
                const o = p?.options || {}
                return o.host === tabOpts.host && Number(o.port || 22) === Number(tabOpts.port || 22) && (o.user || '') === (tabOpts.user || '')
            })
        const opts = liveProfile?.options || tabOpts
        const host = opts.host
        const port = Number(opts.port || 22)
        const user = opts.user || ''
        const auth = typeof opts.auth === 'string' ? opts.auth : null
        let password = typeof opts.password === 'string' ? opts.password : ''
        let privateKey = ''
        let passphrase = ''
        let agent = ''
        const wantPassword = !auth || auth === 'password' || auth === 'keyboardInteractive'
        const wantKey = !auth || auth === 'publicKey'
        const wantAgent = !auth || auth === 'agent'

        if (!host) {
            this.status = 'error'
            this.errorMessage = '无法从当前 SSH 会话读取堡垒机地址'
            this.sync()
            return
        }
        if (wantKey && Array.isArray(opts.privateKeys)) {
            for (const rawPk of opts.privateKeys) {
                if (typeof rawPk !== 'string' || !rawPk) { continue }
                let pkPath = rawPk.replace('%h', host).replace('%r', user)
                pkPath = expandHome(pkPath)
                try {
                    if (pkPath.endsWith('.pub') || !fs.statSync(pkPath).isFile()) { continue }
                    const keyText = fs.readFileSync(pkPath, 'utf8')
                    // ssh2 cannot parse PuTTY's proprietary key format; skip those.
                    if (keyText.trimStart().startsWith('PuTTY-User-Key-File-')) { continue }
                    privateKey = keyText
                    try {
                        const keyHash = crypto.createHash('sha512').update(keyText).digest('hex')
                        const storedPass = await this.passwordStorage.loadPrivateKeyPassword?.(keyHash)
                        if (typeof storedPass === 'string' && storedPass) { passphrase = storedPass }
                    } catch (e) {
                        this.log.warn('[ssh-transfer] could not load private key passphrase', e)
                    }
                    break
                } catch (e) {
                    this.log.warn('[ssh-transfer] could not read private key ' + pkPath, e)
                }
            }
        }
        if (wantAgent) {
            const sock = process.env.SSH_AUTH_SOCK || ''
            if (sock) { agent = sock }
        }
        if (!wantPassword) { password = '' }
        if (wantPassword && !password) {
            // Tabby stores passwords saved with "Set password" / "Remember" in the OS keychain
            // (or the vault), not in config.yaml. Read it through Tabby's own storage service so
            // profiles created by duplicating another profile work too.
            try {
                const stored = await this.passwordStorage.loadPassword({ options: { host, port, user } }, user)
                if (typeof stored === 'string' && stored) { password = stored }
            } catch (e) {
                this.log.warn('[ssh-transfer] could not load stored password', e)
            }
            if (seq !== this.startSeq || this.destroyed) { return }
        }
        if (!password && !privateKey && !agent) {
            this.status = 'error'
            this.errorMessage = '当前 SSH 配置没有可用的登录凭据：请在 Tabby 该账号设置里保存密码、添加私钥，或确保 SSH Agent 正在运行，然后点「重试连接」'
            this.sync()
            return
        }

        this.hostLabel = `${host}:${port}`
        const detected = this.detectTerminalFragment()
        const requested = detected || this.resource || this.cfg().defaultResource || ''
        this.wantResource = requested
        if (/^\d+$/.test(requested)) { this.resource = requested }

        const kaRaw = Number(this.cfg().channelKeepaliveInterval)
        const channelKeepaliveInterval = Number.isFinite(kaRaw) && kaRaw >= 0 ? Math.min(3600, kaRaw) : 60
        const eng = new EngineClient({
            host,
            port,
            user,
            password: password || undefined,
            auth,
            privateKey: privateKey || undefined,
            passphrase: passphrase || undefined,
            agent: agent || undefined,
            resource: requested,
            channelKeepaliveInterval,
        })
        eng.onEvent = (ev) => { if (this.engine === eng) { this.onEngineEvent(ev) } }
        eng.onFatal = (msg) => this.zone.run(() => {
            if (this.destroyed || this.engine !== eng) { return }
            this.connected = false
            this.status = 'error'
            this.errorMessage = msg
            this.loading = false
            this.busy = false
            this.progress = null
            this.targeted = false
            this.targetCommand = ''
            this.targetBusy = false
            this.targetDialogOpen = false
            this.sync()
        })
        this.engine = eng
        eng.start()

        if (this.connectTimer) { clearTimeout(this.connectTimer) }
        this.connectTimer = setTimeout(() => {
            if (this.destroyed || this.status !== 'connecting') { return }
            this.zone.run(() => {
                this.status = 'error'
                this.errorMessage = '连接超时：堡垒机菜单或目标机没有响应'
                this.connected = false
                this.sync()
            })
            this.stopEngine()
        }, 75000)
        this.sync()
    }

    private stopEngine (): void {
        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
        if (this.engine) {
            try { this.engine.destroy() } catch { /* ignore */ }
            this.engine = null
        }
    }

    reconnect (silent = false): void {
        if (this.busy) {
            this.opError = '传输进行中，请等待完成后再重连'
            this.sync()
            return
        }
        if (this.targeted) {
            this.opError = '当前在容器中，请先点「返回」退出容器再重新连接'
            this.sync()
            return
        }
        if (this.switching) { return }
        this.switching = true
        try {
            if (!silent) { this.lastMessage = '' }
            void this.start()
        } finally {
            this.switching = false
        }
    }

    private onEngineEvent (ev: any): void {
        if (this.destroyed) { return }
        this.zone.run(() => {
            switch (ev.ev) {
                case 'ready': {
                    this.resources = ev.resources || []
                    if (this.wantResource && !/^\d+$/.test(this.wantResource)) {
                        const idx = this.matchResource(this.wantResource)
                        if (idx) { this.resource = idx }
                    }
                    this.errorMessage = ''
                    this.sync()
                    break
                }
                case 'selected': {
                    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                    this.direct = !!ev.direct
                    this.resources = ev.resources || this.resources
                    if (this.direct) {
                        this.resource = ''
                    } else {
                        this.resource = ev.resource || this.resource
                        this.wantResource = this.resource
                    }
                    const fallback = ev.cwd || '/'
                    this.cwd = fallback
                    this.pathInput = fallback
                    this.connected = true
                    this.status = 'ready'
                    this.errorMessage = ''
                    this.loading = true
                    this.sync()
                    void this.applyStartPath(fallback).catch(() => { /* handled inside */ })
                    break
                }
                case 'target-prompt': {
                    // The entry command (e.g. ssh) wants a password / passphrase / yes-no answer.
                    this.targetDialogOpen = false
                    this.targetPromptDialog = {
                        prompt: ev.prompt || '请输入密码',
                        secret: ev.secret !== false,
                        input: '',
                        error: '',
                        busy: false,
                    }
                    this.sync()
                    setTimeout(() => this.focusDialogInput('.st-target-prompt-input'), 0)
                    break
                }
                case 'target': {
                    this.targetBusy = false
                    this.targetError = ''
                    this.targetDialogOpen = false
                    this.targetPromptDialog = null
                    const oldDepth = this.targetDepth
                    const newDepth = Number(ev.depth) || (ev.targeted ? 1 : 0)
                    let restoredCwd = ev.cwd || '/'
                    if (ev.expected !== false) {
                        if (ev.targeted && newDepth > oldDepth) {
                            this.targetCwdStack.push(this.cwd || this.pathInput || '')
                        } else if (newDepth < oldDepth) {
                            restoredCwd = this.targetCwdStack.pop() || restoredCwd
                        }
                    }
                    this.targetDepth = newDepth
                    if (ev.expected === false) {
                        // The target exited on its own (pod deleted/restarted, exit typed inside it).
                        // Stop here; never silently fall back to the login host.
                        this.targeted = false
                        this.targetCommand = ''
                        this.targetDepth = 0
                        this.targetCwdStack = []
                        this.connected = false
                        this.status = 'error'
                        this.errorMessage = '目标会话已退出' + (ev.exitCode !== undefined && ev.exitCode !== null && ev.exitCode !== '' ? `（退出码 ${ev.exitCode}）` : '') + '，快传已停止；请重新连接后再进入容器'
                        this.loading = false
                        this.busy = false
                        this.progress = null
                        this.entries = []
                        this.selected.clear()
                        this.activeName = null
                        this.multiSelect = false
                        this.contextMenu = null
                        this.cwd = ''
                        this.pathInput = ''
                        this.opError = ''
                        this.lastMessage = ''
                        this.stopEngine()
                        this.sync()
                        break
                    }
                    if (ev.targeted) {
                        this.targeted = true
                        this.targetCommand = ev.command || this.targetInput || ''
                        const targetCwd = restoredCwd
                        this.cwd = targetCwd
                        this.pathInput = targetCwd
                        this.entries = []
                        this.selected.clear()
                        this.activeName = null
                        this.multiSelect = false
                        this.contextMenu = null
                        this.loading = true
                        this.errorMessage = ''
                        this.opError = ''
                        this.lastMessage = ev.expected
                            ? `已返回上一层：${this.targetCommand}`
                            : (this.targetDepth > 1 ? `已进入容器（第 ${this.targetDepth} 层）：${this.targetCommand}` : `已进入容器：${this.targetCommand}`)
                        this.sync()
                        void this.loadDir(targetCwd).catch(() => { /* handled inside */ })
                    } else {
                        // The user asked to leave the container: go back to the login host browser.
                        const loginCwd = restoredCwd
                        this.targeted = false
                        this.targetCommand = ''
                        this.targetDepth = 0
                        this.cwd = loginCwd
                        this.pathInput = loginCwd
                        this.entries = []
                        this.selected.clear()
                        this.activeName = null
                        this.multiSelect = false
                        this.contextMenu = null
                        this.loading = true
                        this.errorMessage = ''
                        this.opError = ''
                        this.lastMessage = '已退出容器，回到登录机'
                        this.sync()
                        void this.loadDir(loginCwd).catch(() => { /* handled inside */ })
                    }
                    break
                }
                case 'progress': {
                    if (this.progress) {
                        this.progress.bytes = ev.bytes || 0
                        this.progress.total = ev.total || this.progress.total
                    }
                    this.sync()
                    break
                }
                case 'error': {
                    const msg = ev.message || '未知错误'
                    if (this.status === 'connecting') {
                        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                        this.status = 'error'
                        this.errorMessage = '连接失败: ' + msg
                        this.connected = false
                    } else {
                        this.opError = msg
                    }
                    this.sync()
                    break
                }
                case 'fatal': {
                    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                    this.connected = false
                    this.targeted = false
                    this.targetCommand = ''
                    this.targetDepth = 0
                    this.targetCwdStack = []
                    this.targetBusy = false
                    this.targetDialogOpen = false
                    this.targetPromptDialog = null
                    if (this.status !== 'error') {
                        this.status = 'error'
                        this.errorMessage = ev.message || '传输引擎异常退出'
                    }
                    this.loading = false
                    this.busy = false
                    this.progress = null
                    this.sync()
                    break
                }
            }
        })
    }

    private matchResource (frag: string): string {
        const f = String(frag || '').replace(/[.。…]+$/g, '').trim()
        if (!f) { return '' }
        if (/^\d+$/.test(f) && (!this.resources.length || this.resources.some(r => r.index === f))) { return f }
        const r = this.resources.find(x =>
            x.name === f || x.ip === f || x.name.startsWith(f) || f.startsWith(x.name) || x.ip.includes(f) || f.includes(x.ip))
        return r ? r.index : ''
    }

    private detectTerminalFragment (): string {
        try {
            const xterm = this.pane?.frontend?.xterm
            const buf = xterm?.buffer?.active
            if (!buf) { return '' }
            const start = Math.max(0, buf.length - 400)
            let text = ''
            for (let i = start; i < buf.length; i++) {
                const line = buf.getLine(i)
                if (line) { text += line.translateToString(true) + '\n' }
            }
            let last = ''
            const re = /正在连接\s*([^\s，,。]+)/g
            let m: RegExpExecArray | null
            while ((m = re.exec(text)) !== null) { last = m[1] }
            return last.replace(/[.。…]+$/g, '')
        } catch {
            return ''
        }
    }

    private pollTerminal (): void {
        if (this.destroyed || this.busy || this.switching || this.targeted) { return }
        if (this.status !== 'ready' || !this.resources.length) { return }
        const frag = this.detectTerminalFragment()
        if (!frag) { return }
        const idx = this.matchResource(frag)
        if (idx && idx !== this.resource) {
            this.resource = idx
            this.wantResource = idx
            this.lastMessage = `检测到会话已切换到资源 ${idx}，快传面板重连中...`
            this.sync()
            this.reconnect(true)
        }
    }

    async loadDir (p: string): Promise<void> {
        const eng = this.engine
        if (!eng || this.status !== 'ready') { return }
        this.loading = true
        this.opError = ''
        this.contextMenu = null
        const prevCwd = this.cwd
        try {
            const r = await eng.request('list', { path: p || this.cwd || '/' }, 120000)
            this.cwd = r.path || p
            this.pathInput = this.cwd
            this.entries = r.entries || []
            if (this.activeName && !this.entries.some(e => e.type !== 'd' && e.name === this.activeName)) {
                this.activeName = null
            }
            if (this.multiSelect) {
                if (this.cwd !== prevCwd) {
                    this.selected.clear()
                } else {
                    const names = new Set(this.entries.filter(e => e.type !== 'd').map(e => e.name))
                    for (const n of Array.from(this.selected)) {
                        if (!names.has(n)) { this.selected.delete(n) }
                    }
                }
            }
        } catch (e) {
            this.opError = '读取目录失败: ' + errMsg(e)
        } finally {
            this.loading = false
            this.zone.run(() => this.sync())
        }
    }

    refresh (): void {
        if (!this.connected || this.busy) { return }
        this.loadDir(this.cwd || this.pathInput).catch(() => { /* handled */ })
    }

    gotoPath (): void {
        if (!this.connected || this.busy) { return }
        const p = (this.pathInput || '').trim() || this.cwd
        this.loadDir(p).catch(() => { /* handled */ })
    }

    goUp (): void {
        if (!this.connected || this.busy || !this.cwd || this.cwd === '/') { return }
        const parent = this.cwd.split('/').slice(0, -1).join('/') || '/'
        this.loadDir(parent).catch(() => { /* handled */ })
    }

    async goHome (): Promise<void> {
        if (!this.connected || this.busy || !this.engine) { return }
        try {
            const r = await this.engine.request('home', {}, 30000)
            if (r.home) {
                this.loadDir(r.home).catch(() => { /* handled */ })
            }
        } catch (e) {
            this.opError = '返回主目录失败: ' + errMsg(e)
            this.zone.run(() => this.sync())
        }
    }

    onPathInput (ev: Event): void {
        this.pathInput = (ev.target as HTMLInputElement).value
    }

    onResourceChange (ev: Event): void {
        const v = (ev.target as HTMLSelectElement).value
        if (!v || v === this.resource) { return }
        if (this.targeted) {
            this.opError = '当前在容器中，请先点「返回」退出容器再切换资源'
            this.sync()
            return
        }
        if (this.busy) {
            this.opError = '传输进行中，稍后再切换资源'
            this.sync()
            return
        }
        this.resource = v
        this.wantResource = v
        this.reconnect(true)
    }

    get fileEntries (): Entry[] {
        return this.entries.filter(e => e.type !== 'd')
    }

    isSelected (e: Entry): boolean {
        return e.type !== 'd' && this.selected.has(e.name)
    }

    toggleSelected (e: Entry): void {
        if (this.busy || e.type === 'd') { return }
        if (this.selected.has(e.name)) {
            this.selected.delete(e.name)
        } else {
            this.selected.add(e.name)
        }
        this.sync()
    }

    allSelected (): boolean {
        const files = this.fileEntries
        return files.length > 0 && files.every(e => this.selected.has(e.name))
    }

    toggleSelectAll (): void {
        if (this.busy) { return }
        const files = this.fileEntries
        if (this.allSelected()) {
            files.forEach(e => this.selected.delete(e.name))
        } else {
            files.forEach(e => this.selected.add(e.name))
        }
        this.sync()
    }

    toggleMultiSelect (): void {
        if (this.busy) {
            this.opError = '传输进行中，请等待完成后再切换多选'
            this.sync()
            return
        }
        this.multiSelect = !this.multiSelect
        this.selected.clear()
        this.activeName = null
        this.sync()
    }

    downloadSelected (): void {
        if (this.busy || !this.connected || !this.selected.size) { return }
        const names = Array.from(this.selected)
        this.downloadMany(names).catch(() => { /* handled */ })
    }

    private fileClickMode (): 'single' | 'double' | 'none' {
        const v = this.cfg().fileClickMode
        return v === 'double' || v === 'none' ? v : 'single'
    }

    rowTitle (e: Entry): string {
        if (e.type === 'd') { return '点击进入目录，右键更多操作' }
        if (this.multiSelect) { return '点击选择/取消选择，右键更多操作' }
        const mode = this.fileClickMode()
        if (mode === 'double') { return '单击选中，双击下载；右键更多操作' }
        if (mode === 'none') { return '左键不下载；右键选择\u300c下载\u300d或更多操作' }
        return '点击下载到本地 ' + (this.cfg().downloadDir || '~/Downloads') + '，右键更多操作'
    }

    clickHint (): string {
        const dir = this.cfg().downloadDir || '~/Downloads'
        const mode = this.fileClickMode()
        if (mode === 'double') { return `双击文件下载到 ${dir}（单击只选中）` }
        if (mode === 'none') { return `左键不下载文件，右键选择\u300c下载\u300d到 ${dir}` }
        return `点击文件下载到 ${dir}`
    }

    onEntryClick (e: Entry): void {
        if (this.busy) { return }
        if (e.type === 'd') {
            this.loadDir(joinRemote(this.cwd, e.name)).catch(() => { /* handled */ })
        } else if (this.multiSelect) {
            this.toggleSelected(e)
        } else {
            const mode = this.fileClickMode()
            if (mode === 'single') {
                this.activeName = null
                this.download(e.name).catch(() => { /* handled */ })
                return
            }
            // Avoid downloading by accident on a trackpad: remember the highlighted row and
            // let a second click (double-click mode) or the context menu start the download.
            this.activeName = e.name
            this.opError = ''
            this.lastMessage = mode === 'double'
                ? `已选中 ${e.name}，双击下载（或右键选择\u300c下载\u300d）`
                : `已选中 ${e.name}，右键选择\u300c下载\u300d（或更多操作）`
            this.sync()
        }
    }

    onEntryDoubleClick (e: Entry): void {
        if (this.busy || e.type === 'd' || this.multiSelect) { return }
        if (this.fileClickMode() !== 'double') { return }
        this.activeName = e.name
        this.download(e.name).catch(() => { /* handled */ })
    }

    private dialogOpen (): boolean {
        return !!(this.renameTarget || this.inputDialog || this.deleteDialog || this.conflictDialog || this.uploadConflictDialog || this.permDialog || this.dirPicker || this.quickMenuOpen || this.quickConfirm || this.quickResult || this.targetDialogOpen || this.targetPromptDialog)
    }

    private menuHeight (menu: { x: number, y: number, entry: Entry | null }): number {
        if (!menu.entry) { return 220 }
        return menu.entry.type === 'd' ? 420 : 450
    }

    private openContextMenu (ev: MouseEvent, entry: Entry | null): void {
        const menuW = 210
        const winW = typeof window !== 'undefined' ? window.innerWidth : 1024
        const winH = typeof window !== 'undefined' ? window.innerHeight : 768
        const menuH = this.menuHeight({ x: 0, y: 0, entry })
        this.contextMenu = {
            x: Math.max(4, Math.min(Math.round(ev.clientX), winW - menuW - 4)),
            y: Math.max(4, Math.min(Math.round(ev.clientY), winH - menuH - 4)),
            entry,
        }
        this.sync()
    }

    /** Right-click handler for a file/folder row. Suppresses the native menu and opens our own. */
    onRowContextMenu (ev: MouseEvent, e: Entry): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (!this.connected || this.busy || this.switching || this.loading || this.dialogOpen() || this.renaming) { return }
        this.openContextMenu(ev, e)
    }

    /** Right-click handler for the empty list area: actions on the current folder. */
    onBlankContextMenu (ev: MouseEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (!this.connected || this.busy || this.switching || this.loading || this.dialogOpen() || this.renaming) { return }
        this.openContextMenu(ev, null)
    }

    /**
     * Entries a context-menu action applies to. In multi-select mode, when the clicked
     * row is one of the selected files, all selected files are targets; otherwise just
     * the clicked row. Rename always uses only the clicked row.
     */
    private menuTargets (): Entry[] {
        const menu = this.contextMenu
        if (!menu || !menu.entry) { return [] }
        if (this.multiSelect && menu.entry.type !== 'd' && this.selected.has(menu.entry.name)) {
            return this.entries.filter(e => e.type !== 'd' && this.selected.has(e.name))
        }
        return [menu.entry]
    }

    closeContextMenu (): void {
        if (!this.contextMenu) { return }
        this.contextMenu = null
        this.sync()
    }

    downloadFromMenu (): void {
        const entry = this.contextMenu?.entry
        this.closeContextMenu()
        if (!entry || entry.type === 'd' || this.busy) { return }
        this.download(entry.name).catch(() => { /* handled */ })
    }

    downloadCurrentFromMenu (): void {
        const entry = this.contextMenu?.entry
        this.closeContextMenu()
        if (!entry || entry.type === 'd' || this.busy) { return }
        this.download(entry.name, false).catch(() => { /* handled */ })
    }

    downloadFolderFromMenu (): void {
        const entry = this.contextMenu?.entry
        this.closeContextMenu()
        if (!entry || entry.type !== 'd' || this.busy || !this.connected) { return }
        this.downloadFolder(entry).catch(() => { /* handled */ })
    }

    openInputDialogFromMenu (mode: 'newFile' | 'newDir'): void {
        const menu = this.contextMenu
        this.closeContextMenu()
        if (!menu || !this.connected || this.busy || this.dialogOpen()) { return }
        this.inputDialog = {
            mode,
            title: mode === 'newDir' ? '新建文件夹' : '新建文件',
            hint: `位置：${this.cwd || '/'}`,
            value: '',
            error: '',
            busy: false,
            sources: [],
        }
        this.sync()
        setTimeout(() => this.focusDialogInput('.st-dialog-input'), 0)
    }

    openCopyMoveFromMenu (): void {
        const menu = this.contextMenu
        const targets = this.menuTargets()
        this.closeContextMenu()
        if (!menu || !this.connected || this.busy || !targets.length) { return }
        this.inputDialog = {
            mode: 'copyMove',
            title: '复制 / 移动',
            hint: `将 ${targets.length} 个项目复制或移动到（目标目录）：`,
            value: this.cwd || '/',
            error: '',
            busy: false,
            sources: targets.map(e => joinRemote(this.cwd, e.name)),
        }
        this.sync()
        setTimeout(() => this.focusDialogInput('.st-dialog-input'), 0)
    }

    private focusDialogInput (selector: string): void {
        try {
            const el = (this.host?.nativeElement as HTMLElement | undefined)?.querySelector?.(selector) as HTMLInputElement | null
            if (el) { el.focus(); el.select() }
        } catch { /* ignore */ }
    }

    onInputDialogInput (ev: Event): void {
        const dlg = this.inputDialog
        if (!dlg) { return }
        dlg.value = (ev.target as HTMLInputElement).value
        if (dlg.error) {
            dlg.error = ''
            this.sync()
        }
    }

    cancelInputDialog (): void {
        if (!this.inputDialog || this.inputDialog.busy) { return }
        this.inputDialog = null
        this.sync()
    }

    private nameError (name: string): string {
        if (!name) { return '名称不能为空' }
        if (name === '.' || name === '..') { return '名称不能是 . 或 ..' }
        if (name.includes('/') || name.includes('\0')) { return '名称不能包含 / 或 NUL 字符' }
        if (Buffer.byteLength(name, 'utf8') > 255) { return '名称过长（最多 255 字节）' }
        return ''
    }

    async submitInputDialog (): Promise<void> {
        const dlg = this.inputDialog
        const eng = this.engine
        if (!dlg || dlg.mode === 'copyMove' || dlg.busy || !eng || !this.connected || this.busy) { return }
        const name = dlg.value.trim()
        const nerr = this.nameError(name)
        if (nerr) {
            dlg.error = nerr
            this.sync()
            return
        }
        dlg.busy = true
        dlg.error = ''
        this.busy = true
        this.opError = ''
        this.sync()
        try {
            const remotePath = joinRemote(this.cwd, name)
            if (dlg.mode === 'newDir') {
                await eng.request('createDir', { path: remotePath }, 60000)
                this.lastMessage = `已新建文件夹 ${name}`
            } else {
                await eng.request('createFile', { path: remotePath }, 60000)
                this.lastMessage = `已创建文件 ${name}`
            }
            this.busy = false
            this.inputDialog = null
            await this.loadDir(this.cwd)
        } catch (e) {
            this.busy = false
            dlg.busy = false
            dlg.error = '创建失败: ' + errMsg(e)
        } finally {
            this.zone.run(() => this.sync())
        }
    }

    openDirPicker (): void {
        const dlg = this.inputDialog
        if (!dlg || dlg.mode !== 'copyMove' || dlg.busy || !this.connected || this.busy) { return }
        let p = (dlg.value || '').trim() || this.cwd || '/'
        p = path.posix.normalize(p.startsWith('/') ? p : path.posix.join(this.cwd || '/', p))
        if (p.length > 1) { p = p.replace(/\/+$/, '') }
        this.dirPicker = { path: p, entries: [], loading: true, error: '' }
        this.sync()
        this.loadDirPicker().catch(() => { /* handled */ })
    }

    private async loadDirPicker (): Promise<void> {
        const dp = this.dirPicker
        const eng = this.engine
        if (!dp || !eng || !this.connected) { return }
        dp.loading = true
        dp.error = ''
        this.sync()
        try {
            const r = await eng.request('list', { path: dp.path }, 120000)
            if (this.dirPicker !== dp) { return }
            dp.path = r.path || dp.path
            dp.entries = r.entries
                .filter((e: Entry) => e.type === 'd')
                .sort((a: Entry, b: Entry) => a.name.localeCompare(b.name))
                .map((e: Entry) => ({ name: e.name }))
        } catch (e) {
            if (this.dirPicker === dp) { dp.error = errMsg(e) }
        } finally {
            if (this.dirPicker === dp) {
                dp.loading = false
                this.zone.run(() => this.sync())
            }
        }
    }

    cancelDirPicker (): void {
        if (!this.dirPicker) { return }
        this.dirPicker = null
        this.sync()
    }

    dirPickerUp (): void {
        const dp = this.dirPicker
        if (!dp || dp.loading || dp.path === '/') { return }
        dp.path = path.posix.dirname(dp.path) || '/'
        dp.entries = []
        this.loadDirPicker().catch(() => { /* handled */ })
    }

    dirPickerEnter (name: string): void {
        const dp = this.dirPicker
        if (!dp || dp.loading || !name || name === '.' || name === '..') { return }
        dp.path = path.posix.join(dp.path, name)
        dp.entries = []
        this.loadDirPicker().catch(() => { /* handled */ })
    }

    chooseDirPicker (): void {
        const dp = this.dirPicker
        const dlg = this.inputDialog
        if (!dp || dp.loading || !dlg) { return }
        dlg.value = dp.path
        dlg.error = ''
        this.dirPicker = null
        this.sync()
    }

    /** Validate destination and detect conflicts before copying/moving. */
    async prepareCopyMove (op: 'copy' | 'move'): Promise<void> {
        const dlg = this.inputDialog
        const eng = this.engine
        if (!dlg || dlg.mode !== 'copyMove' || dlg.busy || !eng || !this.connected || this.busy) { return }
        const raw = dlg.value.trim()
        if (!raw) {
            dlg.error = '请输入目标目录'
            this.sync()
            return
        }
        let destDir = path.posix.normalize(raw.startsWith('/') ? raw : path.posix.join(this.cwd || '/', raw))
        if (destDir.length > 1) { destDir = destDir.replace(/\/+$/, '') }
        const sources = dlg.sources.slice()
        if (!sources.length) {
            dlg.error = '没有要处理的项目'
            this.sync()
            return
        }
        dlg.busy = true
        dlg.error = ''
        this.sync()
        try {
            const st = await eng.request('stat', { path: destDir }, 60000)
            if (!st.exists) { throw new Error('目标目录不存在: ' + destDir) }
            if (!st.isDir) { throw new Error('目标不是目录: ' + destDir) }
            const label = op === 'copy' ? '复制' : '移动'
            const conflicts: string[] = []
            const nonConflicts: string[] = []
            for (const src of sources) {
                const base = path.posix.basename(src)
                const target = path.posix.join(destDir, base)
                if (target === src) { throw new Error('源路径和目标路径相同: ' + src) }
                if (target.startsWith(src + '/')) {
                    throw new Error(`不能将文件夹${label}到其自身或子目录中: ` + target)
                }
                const ts = await eng.request('stat', { path: target }, 60000)
                if (ts.exists) { conflicts.push(base) } else { nonConflicts.push(src) }
            }
            dlg.busy = false
            if (conflicts.length) {
                this.inputDialog = null
                this.conflictDialog = { op, destDir, sources, conflicts, nonConflicts, busy: false, error: '' }
                this.sync()
            } else {
                this.inputDialog = null
                await this.executeTransfer(op, destDir, sources, false)
            }
        } catch (e) {
            dlg.busy = false
            dlg.error = errMsg(e)
            this.sync()
        }
    }

    cancelConflict (): void {
        if (!this.conflictDialog || this.conflictDialog.busy) { return }
        this.conflictDialog = null
        this.sync()
    }

    async resolveConflicts (kind: 'overwrite' | 'skip'): Promise<void> {
        const c = this.conflictDialog
        if (!c || c.busy || this.busy || !this.connected) { return }
        c.busy = true
        this.sync()
        const op = c.op
        const destDir = c.destDir
        const sources = kind === 'overwrite' ? c.sources.slice() : c.nonConflicts.slice()
        const overwrite = kind === 'overwrite'
        this.conflictDialog = null
        if (!sources.length) { return }
        await this.executeTransfer(op, destDir, sources, overwrite)
    }

    /** Copy or move sources (absolute paths) into destDir one by one, collecting failures. */
    private async executeTransfer (op: 'copy' | 'move', destDir: string, sources: string[], overwrite: boolean): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !sources.length) { return }
        const label = op === 'copy' ? '复制' : '移动'
        const total = sources.length
        let ok = 0
        const failures: string[] = []
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        try {
            for (let i = 0; i < total; i++) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const src = sources[i]
                this.progress = { phase: op, name: path.posix.basename(src), bytes: 0, total: 0, index: i + 1, count: total }
                this.lastMessage = `正在${label} ${i + 1}/${total}：${path.posix.basename(src)}`
                this.zone.run(() => this.sync())
                try {
                    await eng.request(op, { src, destDir, overwrite }, 0)
                    ok++
                } catch (e) {
                    if (this.cancelRequested) { throw e }
                    failures.push(`${path.posix.basename(src)}（${errMsg(e)}）`)
                }
            }
            await this.loadDir(this.cwd)
            if (total === 1 && ok === 1) {
                this.lastMessage = `已${label} ${path.posix.basename(sources[0])} → ${destDir}`
            } else {
                this.lastMessage = `已${label} ${ok}/${total} 个项目 → ${destDir}`
            }
            if (failures.length) {
                this.opError = `有 ${failures.length} 个项目${label}失败: ` + failures.join('；')
            }
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = `已取消${label}`
                if (failures.length) { this.opError = `有 ${failures.length} 个项目${label}失败: ` + failures.join('；') }
                await this.loadDir(this.cwd).catch(() => { /* ignore */ })
            } else {
                this.opError = label + '失败: ' + errMsg(e)
            }
        } finally {
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.zone.run(() => this.sync())
        }
    }

    async copyPathFromMenu (): Promise<void> {
        const menu = this.contextMenu
        if (!menu) { return }
        let text = ''
        if (!menu.entry) {
            text = this.cwd || '/'
        } else {
            const targets = this.menuTargets()
            text = targets.map(e => joinRemote(this.cwd, e.name)).join('\n')
        }
        this.closeContextMenu()
        if (!text) { return }
        let copied = false
        try {
            await navigator.clipboard.writeText(text)
            copied = true
        } catch { /* try Electron clipboard */ }
        if (!copied) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const electron = require('electron')
                electron.clipboard.writeText(text)
                copied = true
            } catch (e) {
                this.opError = '复制路径失败: ' + errMsg(e)
            }
        }
        if (copied) {
            this.opError = ''
            this.lastMessage = text.includes('\n') ? `已复制 ${text.split('\n').length} 个路径` : `已复制路径：${text}`
        }
        this.sync()
    }

    openPermissionsFromMenu (): void {
        const menu = this.contextMenu
        const targets = this.menuTargets()
        this.closeContextMenu()
        if (!menu || !this.connected || this.busy) { return }
        let list: { name: string, path: string, isDir: boolean }[] = targets.map(e => ({
            name: e.name,
            path: joinRemote(this.cwd, e.name),
            isDir: e.type === 'd',
        }))
        if (!menu.entry) {
            list = [{ name: this.cwd || '/', path: this.cwd || '/', isDir: true }]
        }
        if (!list.length) { return }
        this.openPermissionsDialog(list).catch(() => { /* handled */ })
    }

    private async openPermissionsDialog (list: { name: string, path: string, isDir: boolean }[]): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !list.length) { return }
        this.busy = true
        this.opError = ''
        this.lastMessage = '正在读取权限...'
        this.zone.run(() => this.sync())
        try {
            const first = list[0]
            const ident = await eng.request('identity', {}, 30000)
            const st = await eng.request('stat', { path: first.path }, 60000)
            if (!st.exists) { throw new Error('路径不存在: ' + first.path) }
            let users: string[] = []
            let groups: string[] = []
            if (ident.isRoot) {
                try {
                    const ug = await eng.request('usersGroups', {}, 60000)
                    users = ug.users || []
                    groups = ug.groups || []
                } catch { /* picker lists are optional */ }
            }
            const mode = (Number(st.mode) || 0) & 0o7777
            this.permDialog = {
                targets: list,
                hasFolder: list.some(t => t.isDir),
                mode,
                octal: this.modeOctal(mode),
                recursive: false,
                owner: st.owner || '',
                group: st.group || '',
                showOwner: !!ident.isRoot,
                users,
                groups,
                busy: false,
                error: '',
            }
        } catch (e) {
            this.opError = '读取权限失败: ' + errMsg(e)
        } finally {
            this.busy = false
            this.lastMessage = ''
            this.zone.run(() => this.sync())
        }
    }

    permHas (cls: string, bit: number): boolean {
        const d = this.permDialog
        if (!d) { return false }
        const shift = cls === 'u' ? 6 : (cls === 'g' ? 3 : 0)
        return ((d.mode >> shift) & bit) !== 0
    }

    permToggle (cls: string, bit: number, ev: Event): void {
        const d = this.permDialog
        if (!d || d.busy) { return }
        const shift = cls === 'u' ? 6 : (cls === 'g' ? 3 : 0)
        const mask = bit << shift
        d.mode = (ev.target as HTMLInputElement).checked ? (d.mode | mask) : (d.mode & ~mask)
        d.octal = this.modeOctal(d.mode)
        d.error = ''
        this.sync()
    }

    onPermOctalInput (ev: Event): void {
        const d = this.permDialog
        if (!d || d.busy) { return }
        const v = (ev.target as HTMLInputElement).value.trim()
        d.octal = v
        d.error = ''
        if (/^[0-7]{3,4}$/.test(v)) {
            d.mode = parseInt(v, 8)
            this.sync()
        }
    }

    onPermRecursive (ev: Event): void {
        const d = this.permDialog
        if (!d || d.busy) { return }
        d.recursive = (ev.target as HTMLInputElement).checked
        this.sync()
    }

    onPermOwnerInput (ev: Event): void {
        const d = this.permDialog
        if (!d || d.busy) { return }
        d.owner = (ev.target as HTMLInputElement).value
        if (d.error) { d.error = ''; this.sync() }
    }

    onPermGroupInput (ev: Event): void {
        const d = this.permDialog
        if (!d || d.busy) { return }
        d.group = (ev.target as HTMLInputElement).value
        if (d.error) { d.error = ''; this.sync() }
    }

    cancelPermissions (): void {
        if (!this.permDialog || this.permDialog.busy) { return }
        this.permDialog = null
        this.sync()
    }

    async applyPermissions (): Promise<void> {
        const d = this.permDialog
        const eng = this.engine
        if (!d || d.busy || !eng || !this.connected || this.busy) { return }
        const octal = d.octal.trim()
        if (!/^[0-7]{3,4}$/.test(octal)) {
            d.error = '请输入 3–4 位八进制权限（例如 755 或 4755）'
            this.sync()
            return
        }
        const owner = d.owner.trim()
        const group = d.group.trim()
        if (d.showOwner && !owner && !group) {
            d.error = '请输入所有者或属组'
            this.sync()
            return
        }
        const total = d.targets.length
        this.permDialog = null
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        let ok = 0
        const failures: string[] = []
        try {
            for (let i = 0; i < total; i++) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const t = d.targets[i]
                this.progress = { phase: 'chmod', name: t.name, bytes: 0, total: 0, index: i + 1, count: total }
                this.lastMessage = `正在应用权限 ${i + 1}/${total}：${t.name}`
                this.zone.run(() => this.sync())
                try {
                    const recursive = t.isDir && d.recursive
                    await eng.request('chmod', { path: t.path, mode: octal, recursive }, 0)
                    if (d.showOwner && (owner || group)) {
                        await eng.request('chown', { path: t.path, owner, group, recursive }, 0)
                    }
                    ok++
                } catch (e) {
                    if (this.cancelRequested) { throw e }
                    failures.push(`${t.name}（${errMsg(e)}）`)
                }
            }
            await this.loadDir(this.cwd)
            this.lastMessage = total === 1 ? `已更新 ${ok} 项权限` : `已更新 ${ok}/${total} 项权限`
            if (failures.length) {
                this.opError = `有 ${failures.length} 项权限修改失败: ` + failures.join('；')
            }
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = '已取消权限修改'
                if (failures.length) { this.opError = `有 ${failures.length} 项权限修改失败: ` + failures.join('；') }
                await this.loadDir(this.cwd).catch(() => { /* ignore */ })
            } else {
                this.opError = '应用权限失败: ' + errMsg(e)
            }
        } finally {
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.zone.run(() => this.sync())
        }
    }

    deleteFromMenu (): void {
        const targets = this.menuTargets()
        this.closeContextMenu()
        if (!this.connected || this.busy || !targets.length) { return }
        this.deleteDialog = {
            items: targets,
            hasFolder: targets.some(e => e.type === 'd'),
            error: '',
            busy: false,
        }
        this.sync()
    }

    cancelDelete (): void {
        if (!this.deleteDialog || this.deleteDialog.busy) { return }
        this.deleteDialog = null
        this.sync()
    }

    async confirmDelete (): Promise<void> {
        const d = this.deleteDialog
        const eng = this.engine
        if (!d || d.busy || !eng || !this.connected || this.busy) { return }
        this.deleteDialog = null
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        const total = d.items.length
        let ok = 0
        const failures: string[] = []
        try {
            for (let i = 0; i < total; i++) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const it = d.items[i]
                this.progress = { phase: 'delete', name: it.name, bytes: 0, total: 0, index: i + 1, count: total }
                this.lastMessage = `正在删除 ${i + 1}/${total}：${it.name}`
                this.zone.run(() => this.sync())
                try {
                    await eng.request('remove', { path: joinRemote(this.cwd, it.name) }, 0)
                    ok++
                    if (this.multiSelect) { this.selected.delete(it.name) }
                } catch (e) {
                    if (this.cancelRequested) { throw e }
                    failures.push(`${it.name}（${errMsg(e)}）`)
                }
            }
            await this.loadDir(this.cwd)
            this.lastMessage = `已删除 ${ok}/${total} 项`
            if (failures.length) {
                this.opError = `有 ${failures.length} 项删除失败: ` + failures.join('；')
            }
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = '已取消删除'
                if (failures.length) { this.opError = `有 ${failures.length} 项删除失败: ` + failures.join('；') }
                await this.loadDir(this.cwd).catch(() => { /* ignore */ })
            } else {
                this.opError = '删除失败: ' + errMsg(e)
            }
        } finally {
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.zone.run(() => this.sync())
        }
    }

    /** Recursively download a remote folder. Prefers a remote tar.gz stream and falls back to per-file downloads. */
    private async downloadFolder (entry: Entry): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || entry.type !== 'd') { return }
        const cfg = this.cfg()
        const downloadDir = expandHome(cfg.downloadDir || '~/Downloads')
        const remoteDir = joinRemote(this.cwd, entry.name)
        const localBase = uniqueLocalDir(downloadDir, entry.name)
        const token = crypto.randomBytes(6).toString('hex')
        const remoteTgz = `/tmp/qft-dl-${token}.tgz`
        const localTgz = path.join(os.tmpdir(), `qft-dl-${token}.tgz`)
        const startedAt = Date.now()
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        try {
            fs.mkdirSync(localBase, { recursive: true })
            try {
                const res = await this.downloadFolderTar(entry, localBase, remoteDir, remoteTgz, localTgz)
                const secs = (Date.now() - startedAt) / 1000
                this.lastMessage = res.files
                    ? `已下载文件夹 ${entry.name}：${res.files} 个文件 → ${localBase}（共 ${this.formatSize(res.bytes)}，${secs.toFixed(1)}s）`
                    : `已下载空文件夹 ${entry.name} → ${localBase}`
                if (res.skipped) { this.lastMessage += `（已跳过 ${res.skipped} 个符号链接/特殊文件）` }
            } catch (e) {
                if (this.cancelRequested || errMsg(e) === '已取消') { throw e }
                this.log.warn('[ssh-transfer] tar download failed, falling back to per-file download', e)
                // Remove anything a partial extraction may have left behind before retrying per file.
                fs.rmSync(localBase, { recursive: true, force: true })
                fs.mkdirSync(localBase, { recursive: true })
                await this.downloadFolderPerFile(entry, localBase, remoteDir)
            }
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = '已取消下载文件夹'
            } else {
                this.opError = '下载文件夹失败: ' + errMsg(e)
            }
        } finally {
            try { fs.rmSync(localTgz, { force: true }) } catch { /* ignore */ }
            try {
                // Also clean up on cancel: a cancelled tar leaves a partial archive in /tmp.
                if (this.engine && this.connected) {
                    await this.engine.request('exec', { cmd: `rm -f -- ${shellQuote(remoteTgz)}`, timeoutMs: 30000 }, 0)
                }
            } catch { /* ignore cleanup failure */ }
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.zone.run(() => this.sync())
        }
    }

    private async downloadFolderTar (entry: Entry, localBase: string, remoteDir: string, remoteTgz: string, localTgz: string): Promise<{ files: number, bytes: number, skipped: number }> {
        const eng = this.engine
        if (!eng) { throw new Error('传输引擎未运行') }
        const parent = path.posix.dirname(remoteDir)
        const base = path.posix.basename(remoteDir)
        this.progress = { phase: 'tar', name: entry.name, bytes: 0, total: 0 }
        this.lastMessage = `正在打包远程文件夹 ${entry.name}...`
        this.zone.run(() => this.sync())
        const cmd = `cd -- ${shellQuote(parent)} && tar -czf ${shellQuote(remoteTgz)} -- ${shellQuote('./' + base)} 2>&1 && echo QFT_TAR_OK`
        const out = await eng.request('exec', { cmd, timeoutMs: 1800000 }, 0)
        if (!String(out).includes('QFT_TAR_OK')) { throw new Error('远端打包失败: ' + String(out).trim()) }
        if (this.cancelRequested) { throw new Error('已取消') }
        this.progress = { phase: 'download', name: entry.name + '.tar.gz', bytes: 0, total: 0 }
        this.lastMessage = `正在下载文件夹归档 ${entry.name}...`
        this.zone.run(() => this.sync())
        const dl = await eng.request('download', { path: remoteTgz, localDir: path.dirname(localTgz), localName: path.basename(localTgz) }, 0)
        if (this.cancelRequested) { throw new Error('已取消') }
        this.progress = { phase: 'extract', name: entry.name, bytes: 0, total: 0 }
        this.lastMessage = `正在解压文件夹 ${entry.name}...`
        this.zone.run(() => this.sync())
        return await this.extractLocalArchive(dl.localPath || localTgz, localBase, entry.name)
    }

    private async extractLocalArchive (archive: string, localBase: string, entryName: string): Promise<{ files: number, bytes: number, skipped: number }> {
        const list = await this.runLocal('tar', ['-tzf', archive])
        const lines = String(list).split(/\r?\n/).filter(l => l.length > 0)
        const prefix = './' + entryName
        for (const raw of lines) {
            const l = raw.replace(/\/+$/, '')
            if (!l || l.startsWith('/') || /^[A-Za-z]:/.test(l) || l.split('/').includes('..')) {
                throw new Error('归档条目异常: ' + raw)
            }
            if (l !== prefix && !l.startsWith(prefix + '/')) {
                throw new Error('归档条目不在目标文件夹内: ' + raw)
            }
        }
        await this.runLocal('tar', ['-xzf', archive, '-C', localBase, '--strip-components=2'])
        let skipped = 0
        const clean = (dir: string): void => {
            for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, it.name)
                if (it.isSymbolicLink()) {
                    fs.unlinkSync(p)
                    skipped++
                } else if (it.isDirectory()) {
                    clean(p)
                }
            }
        }
        clean(localBase)
        let files = 0
        let bytes = 0
        const count = (dir: string): void => {
            for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, it.name)
                if (it.isDirectory()) {
                    count(p)
                } else if (it.isFile()) {
                    files++
                    try { bytes += fs.statSync(p).size } catch { /* ignore */ }
                }
            }
        }
        count(localBase)
        return { files, bytes, skipped }
    }

    private runLocal (cmd: string, args: string[], timeout = 600000): Promise<string> {
        return new Promise((resolve, reject) => {
            cp.execFile(cmd, args, { maxBuffer: 256 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
                if (err) {
                    reject(new Error(String(stderr || err.message || err).trim()))
                    return
                }
                resolve(String(stdout || ''))
            })
        })
    }

    private async downloadFolderPerFile (entry: Entry, localBase: string, remoteDir: string): Promise<void> {
        const eng = this.engine
        if (!eng) { throw new Error('传输引擎未运行') }
        this.progress = null
        const files: { remotePath: string, relPath: string, size: number }[] = []
        let skipped = 0
        const walk = async (dir: string, rel: string): Promise<void> => {
            if (this.cancelRequested) { throw new Error('已取消') }
            const r = await eng.request('list', { path: dir }, 120000)
            const base = r.path || dir
            for (const e of r.entries) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const childRel = rel ? rel + '/' + e.name : e.name
                if (e.type === 'd') {
                    fs.mkdirSync(path.join(localBase, childRel), { recursive: true })
                    await walk(joinRemote(base, e.name), childRel)
                } else if (e.type === 'f') {
                    files.push({ remotePath: joinRemote(base, e.name), relPath: childRel, size: e.size })
                } else {
                    skipped++
                }
            }
        }
        await walk(remoteDir, '')
        let ok = 0
        let totalBytes = 0
        let totalSeconds = 0
        const failures: string[] = []
        for (let i = 0; i < files.length; i++) {
            if (this.cancelRequested) { throw new Error('已取消') }
            const f = files[i]
            this.progress = { phase: 'download', name: f.relPath, bytes: 0, total: f.size, index: i + 1, count: files.length }
            this.lastMessage = `正在下载文件夹 ${entry.name}：${i + 1}/${files.length} 个文件...`
            this.zone.run(() => this.sync())
            try {
                const localDir = path.join(localBase, path.posix.dirname(f.relPath))
                fs.mkdirSync(localDir, { recursive: true })
                const r = await eng.request('download', { path: f.remotePath, localDir, localName: path.posix.basename(f.relPath) }, 0)
                ok++
                totalBytes += Number(r.bytes || 0)
                totalSeconds += Number(r.seconds || 0)
            } catch (e) {
                if (this.cancelRequested) { throw e }
                failures.push(`${f.relPath}（${errMsg(e)}）`)
            }
        }
        if (!files.length) {
            this.lastMessage = `已下载空文件夹 ${entry.name} → ${localBase}`
        } else {
            this.lastMessage = `已下载文件夹 ${entry.name}：${ok}/${files.length} 个文件 → ${localBase}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
        }
        if (skipped) { this.lastMessage += `（已跳过 ${skipped} 个符号链接/特殊文件）` }
        if (failures.length) { this.opError = `有 ${failures.length} 个文件下载失败: ` + failures.join('；') }
    }

    startRenameFromMenu (): void {
        const entry = this.contextMenu?.entry
        this.closeContextMenu()
        if (!entry || !this.connected || this.busy || this.renaming) { return }
        this.renameTarget = entry
        this.renameValue = entry.name
        this.renameError = ''
        this.renaming = false
        this.sync()
        setTimeout(() => this.focusRenameInput(), 0)
    }

    private focusRenameInput (): void {
        try {
            const el = (this.host?.nativeElement as HTMLElement | undefined)?.querySelector?.('.st-rename-input') as HTMLInputElement | null
            if (el) { el.focus(); el.select() }
        } catch { /* ignore */ }
    }

    onRenameInput (ev: Event): void {
        this.renameValue = (ev.target as HTMLInputElement).value
        if (this.renameError) { this.renameError = '' }
    }

    cancelRename (): void {
        if (this.renaming) { return }
        this.renameTarget = null
        this.renameValue = ''
        this.renameError = ''
        this.sync()
    }

    async commitRename (): Promise<void> {
        if (this.renaming) { return }
        const target = this.renameTarget
        const eng = this.engine
        if (!target || !eng || !this.connected || this.busy) { return }
        const oldName = target.name
        const newName = this.renameValue.trim()
        if (!newName) {
            this.renameError = '名称不能为空'
            this.sync()
            return
        }
        if (newName === oldName) {
            this.cancelRename()
            return
        }
        if (newName === '.' || newName === '..' || newName.includes('/') || newName.includes('\0')) {
            this.renameError = '名称不能包含 /，也不能是 . 或 ..'
            this.sync()
            return
        }
        if (Buffer.byteLength(newName, 'utf8') > 255) {
            this.renameError = '名称过长（最多 255 字节）'
            this.sync()
            return
        }
        this.renaming = true
        this.renameError = ''
        this.sync()
        try {
            await eng.request('rename', { path: joinRemote(this.cwd, oldName), newName }, 60000)
            this.renaming = false
            this.renameTarget = null
            this.renameValue = ''
            this.lastMessage = `已重命名 ${oldName} → ${newName}`
            this.opError = ''
            if (this.multiSelect && this.selected.has(oldName)) {
                this.selected.delete(oldName)
                this.selected.add(newName)
            }
            await this.loadDir(this.cwd)
            this.sync()
        } catch (e) {
            this.renaming = false
            this.renameError = '重命名失败: ' + errMsg(e)
            this.sync()
        }
    }

    @HostListener('document:keydown', ['$event'])
    onDocumentKeydown (ev: KeyboardEvent): void {
        if (ev.key === 'Escape') {
            if (this.targetPromptDialog) {
                this.cancelTargetPrompt()
            } else if (this.targetDialogOpen) {
                this.cancelTargetDialog()
            } else if (this.quickConfirm) {
                this.cancelQuickConfirm()
            } else if (this.quickMenuOpen) {
                this.closeQuickMenu()
            } else if (this.quickResult) {
                this.closeQuickResult()
            } else if (this.dirPicker) {
                this.cancelDirPicker()
            } else if (this.renameTarget) {
                if (!this.renaming) { this.cancelRename() }
            } else if (this.inputDialog) {
                this.cancelInputDialog()
            } else if (this.deleteDialog) {
                this.cancelDelete()
            } else if (this.conflictDialog) {
                this.cancelConflict()
            } else if (this.uploadConflictDialog) {
                this.cancelUploadConflicts()
            } else if (this.permDialog) {
                this.cancelPermissions()
            } else if (this.contextMenu) {
                this.closeContextMenu()
            }
            return
        }
        const el = ev.target as HTMLElement | null
        const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as any).isContentEditable)
        if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) { return }
        if (ev.key === 'F2') {
            if (!this.connected || this.busy || this.switching || this.loading || this.renaming || this.dialogOpen()) { return }
            if (this.contextMenu?.entry) {
                this.startRenameFromMenu()
                ev.preventDefault()
                return
            }
            if (this.multiSelect && this.selected.size === 1) {
                const name = Array.from(this.selected)[0]
                const e = this.entries.find(x => x.name === name)
                if (e) {
                    this.renameTarget = e
                    this.renameValue = e.name
                    this.renameError = ''
                    this.renaming = false
                    this.sync()
                    setTimeout(() => this.focusRenameInput(), 0)
                    ev.preventDefault()
                }
            }
            return
        }
        if (ev.key === 'Delete') {
            if (!this.connected || this.busy || this.switching || this.loading || this.renaming || this.dialogOpen()) { return }
            if (this.contextMenu?.entry) {
                this.deleteFromMenu()
                ev.preventDefault()
                return
            }
            if (this.multiSelect && this.selected.size) {
                const targets = this.entries.filter(e => e.type !== 'd' && this.selected.has(e.name))
                if (targets.length) {
                    this.deleteDialog = { items: targets, hasFolder: targets.some(e => e.type === 'd'), error: '', busy: false }
                    this.sync()
                    ev.preventDefault()
                }
            }
        }
    }

    progressLabel (phase: string): string {
        switch (phase) {
            case 'download': return '下载'
            case 'upload': return '上传'
            case 'copy': return '复制'
            case 'move': return '移动'
            case 'delete': return '删除'
            case 'chmod': return '权限'
            case 'tar': return '打包'
            case 'extract': return '解压'
            case 'exec': return '执行'
            default: return phase || ''
        }
    }

    /** Ask the engine to abort the running operation; task loops stop at the next boundary. */
    cancelTask (): void {
        if (!this.busy || this.cancelRequested) { return }
        this.cancelRequested = true
        this.opError = ''
        this.lastMessage = '正在取消当前操作...'
        try { this.engine?.cancel('已取消') } catch { /* ignore */ }
        this.sync()
    }

    private modeOctal (mode: number): string {
        const m = (Number(mode) || 0) & 0o7777
        return (m & 0o7000) ? m.toString(8).padStart(4, '0') : (m & 0o777).toString(8).padStart(3, '0')
    }

    permHasSpecial (key: string): boolean {
        const d = this.permDialog
        const sp = this.permSpecials.find(x => x.key === key)
        return !!d && !!sp && (d.mode & sp.bit) !== 0
    }

    permToggleSpecial (key: string, ev: Event): void {
        const d = this.permDialog
        const sp = this.permSpecials.find(x => x.key === key)
        if (!d || !sp || d.busy) { return }
        d.mode = (ev.target as HTMLInputElement).checked ? (d.mode | sp.bit) : (d.mode & ~sp.bit)
        d.octal = this.modeOctal(d.mode)
        d.error = ''
        this.sync()
    }

    async download (name: string, verify = true): Promise<void> {
        await this.downloadMany([name], verify)
    }

    private async downloadMany (names: string[], verify = true): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !names.length) { return }
        const cfg = this.cfg()
        const localDir = expandHome(cfg.downloadDir || '~/Downloads')
        const total = names.length
        const leaveMulti = this.multiSelect
        let okCount = 0
        let totalBytes = 0
        let totalSeconds = 0
        const failures: string[] = []
        const failedNames: string[] = []
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.zone.run(() => this.sync())
        let wasCancelled = false
        try {
            for (let i = 0; i < names.length; i++) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const name = names[i]
                const remotePath = joinRemote(this.cwd, name)
                const entry = this.entries.find(x => x.name === name)
                this.progress = { phase: 'download', name, bytes: 0, total: entry?.size || 0, index: i + 1, count: total }
                this.zone.run(() => this.sync())
                try {
                    const r = await eng.request('download', { path: remotePath, localDir, verify }, 0)
                    okCount++
                    totalBytes += Number(r.bytes || 0)
                    totalSeconds += Number(r.seconds || 0)
                    if (total === 1) {
                        const suffix = verify ? '' : '，未校验'
                        this.lastMessage = `${verify ? '已下载' : '已下载当前内容'} ${name} → ${r.localPath}（${this.formatSize(r.bytes)}，${Number(r.seconds || 0).toFixed(1)}s${suffix}）`
                    }
                } catch (e) {
                    if (this.cancelRequested) { throw e }
                    failures.push(`${name}（${errMsg(e)}）`)
                    failedNames.push(name)
                    if (total === 1) { this.opError = '下载失败: ' + errMsg(e) }
                }
            }
            if (total > 1) {
                if (okCount) {
                    this.lastMessage = `${verify ? '已下载' : '已下载当前内容'} ${okCount}/${total} 个文件 → ${localDir}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s${verify ? '' : '，未校验'}）`
                }
                if (failures.length) {
                    this.opError = `有 ${failures.length} 个文件下载失败: ` + failures.join('；')
                }
            }
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                wasCancelled = true
                this.lastMessage = okCount ? `已下载 ${okCount}/${total} 个文件后取消` : '已取消下载'
                if (failures.length) { this.opError = `有 ${failures.length} 个文件下载失败: ` + failures.join('；') }
            } else {
                this.opError = '下载失败: ' + errMsg(e)
            }
        } finally {
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            if (leaveMulti) {
                if (wasCancelled) {
                    // Keep the original selection while multi-select stays on; nothing is cleared
                    // so the user can retry immediately.
                    this.multiSelect = true
                } else if (failures.length) {
                    // Stay in multi-select mode with the failed files still selected so they
                    // can be retried with one click.
                    this.multiSelect = true
                    this.selected = new Set(failedNames)
                } else {
                    this.multiSelect = false
                    this.selected.clear()
                }
            }
            this.zone.run(() => this.sync())
        }
    }

    pickUpload (): void {
        if (!this.connected || this.busy) { return }
        const input = this.uploadInput || (this.uploadInput = document.createElement('input'))
        input.type = 'file'
        input.multiple = true
        input.style.display = 'none'
        input.onchange = () => {
            const files = Array.from(input.files || [])
            input.value = ''
            if (!files.length) { return }
            const paths: string[] = []
            for (const f of files) {
                const p = this.pathForFile(f)
                if (p) { paths.push(p) }
            }
            if (paths.length) {
                this.uploadPaths(paths).catch(() => { /* handled */ })
            } else {
                this.opError = '无法读取所选文件的本地路径'
                this.sync()
            }
        }
        input.click()
    }

    pickUploadFolder (): void {
        if (!this.connected || this.busy) { return }
        const input = this.folderInput || (this.folderInput = document.createElement('input'))
        input.type = 'file'
        input.multiple = true
        ;(input as any).webkitdirectory = true
        input.style.display = 'none'
        input.onchange = () => {
            const files = Array.from(input.files || [])
            input.value = ''
            if (!files.length) {
                this.opError = '所选文件夹为空（只有空目录时无法通过按钮上传，请直接把文件夹拖到面板上）'
                this.sync()
                return
            }
            const root = this.folderRootFor(files)
            if (root) {
                this.uploadPaths([root]).catch(() => { /* handled */ })
            } else {
                this.opError = '无法读取所选文件夹的本地路径'
                this.sync()
            }
        }
        input.click()
    }

    /** Derive the absolute path of the selected folder from webkitRelativePath + webUtils path. */
    private folderRootFor (files: File[]): string {
        try {
            const f: any = files[0]
            const rel = String(f.webkitRelativePath || '').replace(/\\/g, '/')
            const abs = this.pathForFile(f)
            if (!rel || !abs) { return '' }
            const absNorm = abs.replace(/\\/g, '/')
            if (!absNorm.endsWith('/' + rel)) { return '' }
            // webkitRelativePath starts with the selected folder name (e.g. "myfolder/a.txt"),
            // so the folder itself is the parent + first path segment; keep a fallback in case
            // a platform omits the folder prefix.
            const parent = absNorm.slice(0, absNorm.length - rel.length - 1)
            const first = rel.split('/')[0]
            const candidates = [parent + '/' + first, parent]
            for (const c of candidates) {
                if (!c) { continue }
                try {
                    if (fs.statSync(c).isDirectory()) { return path.normalize(c) }
                } catch { /* try next */ }
            }
            return ''
        } catch {
            return ''
        }
    }

    onFilePicked (ev: Event): void {
        const input = ev.target as HTMLInputElement
        const files = Array.from(input.files || [])
        input.value = ''
        const paths: string[] = []
        for (const f of files) {
            const p = this.pathForFile(f)
            if (p) { paths.push(p) }
        }
        if (paths.length) {
            this.uploadPaths(paths).catch(() => { /* handled */ })
        }
    }

    onDragEnter (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (!this.connected || this.busy) { return }
        this.dragging = true
        this.sync()
    }

    onDragOver (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.dataTransfer) { ev.dataTransfer.dropEffect = 'copy' }
        if (!this.dragging && this.connected && !this.busy) {
            this.dragging = true
            this.sync()
        }
    }

    onDragLeave (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        const root = (ev.currentTarget as HTMLElement)
        const rel = ev.relatedTarget as Node | null
        if (!rel || !root || !root.contains(rel)) {
            this.dragging = false
            this.sync()
        }
    }

    onDrop (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        this.dragging = false
        const files = Array.from(ev.dataTransfer?.files || [])
        if (!this.connected || !this.engine) {
            this.opError = '尚未连接目标机'
            this.sync()
            return
        }
        if (this.busy) {
            this.opError = '有传输正在进行，请稍候'
            this.sync()
            return
        }
        const paths: string[] = []
        for (const f of files) {
            const p = this.pathForFile(f)
            if (p) { paths.push(p) } else if (f && f.name) {
                this.opError = '无法获取本地路径（仅支持从访达拖入本地文件或文件夹）: ' + f.name
            }
        }
        if (!paths.length) {
            if (!this.opError) { this.opError = '没有可上传的文件' }
            this.sync()
            return
        }
        this.uploadPaths(paths).catch(() => { /* handled */ })
    }

    private async uploadPaths (paths: string[]): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !paths.length) { return }
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        try {
            const dirs: string[] = []
            const files: UploadFile[] = []
            const folders: string[] = []
            let skipped = 0
            for (const p of paths) {
                let st: fs.Stats
                try {
                    st = await fs.promises.stat(p)
                } catch (e) {
                    throw new Error(`无法读取本地文件 ${p}: ${errMsg(e)}`)
                }
                if (st.isDirectory()) {
                    const rootName = path.basename(p) || 'folder'
                    folders.push(rootName)
                    await this.walkLocalDir(p, rootName, dirs, files, { n: 0 }, (n) => { skipped += n })
                } else if (st.isFile()) {
                    files.push({ localPath: p, relativePath: path.basename(p), size: st.size })
                } else {
                    throw new Error('不支持的文件类型: ' + path.basename(p))
                }
            }
            const singleName = paths.length === 1 && !folders.length && files.length === 1 ? files[0].relativePath : ''
            const items: PlannedUpload[] = files.map(f => {
                const remoteDest = joinRemote(this.cwd || '/', f.relativePath)
                return {
                    localPath: f.localPath,
                    relPath: f.relativePath,
                    remoteDir: path.posix.dirname(remoteDest),
                    remoteName: path.posix.basename(remoteDest),
                    size: f.size,
                }
            })
            const conflicts: PlannedUpload[] = []
            const nonConflicts: PlannedUpload[] = []
            for (const it of items) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const st = await eng.request('stat', { path: joinRemote(it.remoteDir, it.remoteName) }, 60000)
                if (st.exists) { conflicts.push(it) } else { nonConflicts.push(it) }
            }
            this.progress = null
            if (conflicts.length) {
                this.busy = false
                this.cancelRequested = false
                this.uploadConflictDialog = {
                    destDir: this.cwd || '/', items, conflicts, nonConflicts, folders, dirs, skipped, singleName, busy: false, error: '',
                }
                this.zone.run(() => this.sync())
                return
            }
            this.busy = false
            await this.executeUpload(folders, dirs, skipped, singleName, items)
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = '已取消上传'
            } else {
                this.opError = '上传失败: ' + errMsg(e)
            }
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.zone.run(() => this.sync())
        }
    }

    cancelUploadConflicts (): void {
        const dlg = this.uploadConflictDialog
        if (!dlg || dlg.busy) { return }
        this.uploadConflictDialog = null
        this.busy = false
        this.progress = null
        this.cancelRequested = false
        this.sync()
    }

    async resolveUploadConflicts (kind: 'skip' | 'rename' | 'overwrite'): Promise<void> {
        const dlg = this.uploadConflictDialog
        const eng = this.engine
        if (!dlg || dlg.busy || this.busy || !eng || !this.connected) { return }
        dlg.busy = true
        dlg.error = ''
        this.sync()
        try {
            let items: PlannedUpload[]
            if (kind === 'skip') {
                items = dlg.nonConflicts.slice()
            } else if (kind === 'overwrite') {
                items = dlg.items.slice()
            } else {
                const conflictKeys = new Set(dlg.conflicts.map(c => c.remoteDir + '\u0000' + c.remoteName))
                items = []
                for (const it of dlg.items) {
                    if (!conflictKeys.has(it.remoteDir + '\u0000' + it.remoteName)) {
                        items.push(it)
                    } else {
                        const newName = await this.uniqueRemoteName(it.remoteDir, it.remoteName)
                        const slash = it.relPath.lastIndexOf('/')
                        const newRel = slash >= 0 ? it.relPath.slice(0, slash + 1) + newName : newName
                        items.push({ ...it, remoteName: newName, relPath: newRel })
                    }
                }
            }
            if (!items.length) {
                this.uploadConflictDialog = null
                this.busy = false
                this.lastMessage = '已跳过冲突文件'
                this.cancelRequested = false
                this.sync()
                return
            }
            const folders = dlg.folders.slice()
            const dirs = dlg.dirs.slice()
            const skipped = dlg.skipped
            const singleName = dlg.singleName
            this.uploadConflictDialog = null
            await this.executeUpload(folders, dirs, skipped, singleName, items)
        } catch (e) {
            dlg.busy = false
            dlg.error = errMsg(e)
            this.sync()
        }
    }

    private async uniqueRemoteName (dir: string, name: string): Promise<string> {
        const eng = this.engine
        if (!eng) { throw new Error('传输引擎未运行') }
        const ext = path.posix.extname(name)
        const base = ext ? name.slice(0, -ext.length) : name
        for (let i = 1; i <= 9999; i++) {
            const candidate = `${base} (${i})${ext}`
            const st = await eng.request('stat', { path: joinRemote(dir, candidate) }, 60000)
            if (!st.exists) { return candidate }
        }
        throw new Error('找不到可用的新名称: ' + name)
    }

    private async executeUpload (folders: string[], dirs: string[], skipped: number, singleName: string, items: PlannedUpload[]): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy) { return }
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        const total = items.length
        let ok = 0
        let totalBytes = 0
        let totalSeconds = 0
        const failures: string[] = []
        try {
            if (dirs.length) {
                this.lastMessage = '正在创建远端目录...'
                this.zone.run(() => this.sync())
                const remoteDirs = dirs.map(d => joinRemote(this.cwd || '/', d))
                await eng.request('mkdirp', { paths: remoteDirs }, 0)
            }
            for (let i = 0; i < total; i++) {
                if (this.cancelRequested) { throw new Error('已取消') }
                const f = items[i]
                this.progress = { phase: 'upload', name: f.relPath, bytes: 0, total: f.size, index: i + 1, count: total }
                this.lastMessage = ''
                this.zone.run(() => this.sync())
                try {
                    const r = await eng.request('upload', {
                        localPath: f.localPath,
                        remoteDir: f.remoteDir,
                        remoteName: f.remoteName,
                    }, 0)
                    ok++
                    totalBytes += Number(r.bytes || f.size)
                    totalSeconds += Number(r.seconds || 0)
                    if (singleName && total === 1) {
                        this.lastMessage = `已上传 ${singleName} → ${r.remotePath || joinRemote(f.remoteDir, f.remoteName)}（${this.formatSize(r.bytes)}，${Number(r.seconds || 0).toFixed(1)}s）`
                    }
                } catch (e) {
                    if (this.cancelRequested) { throw e }
                    failures.push(`${f.relPath}（${errMsg(e)}）`)
                }
            }
            if (!singleName) {
                if (!items.length && folders.length === 1) {
                    this.lastMessage = `已创建远端文件夹 ${folders[0]} → ${joinRemote(this.cwd || '/', folders[0])}`
                } else if (folders.length === 1 && items.length >= 1) {
                    this.lastMessage = `已上传文件夹 ${folders[0]}：${items.length} 个文件 → ${joinRemote(this.cwd || '/', folders[0])}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                } else if (folders.length) {
                    this.lastMessage = `已上传 ${folders.length} 个文件夹（${items.length} 个文件）→ ${this.cwd || '/'}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                } else {
                    this.lastMessage = `已上传 ${items.length} 个文件 → ${this.cwd || '/'}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                }
            }
            if (skipped) { this.lastMessage += `（已跳过 ${skipped} 个符号链接/特殊文件）` }
            if (failures.length) {
                this.opError = `有 ${failures.length} 个文件上传失败: ` + failures.join('；')
            }
            this.progress = null
            await this.loadDir(this.cwd).catch(() => { /* handled */ })
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = ok ? `已上传 ${ok}/${total} 个文件后取消` : '已取消上传'
                if (failures.length) { this.opError = `有 ${failures.length} 个文件上传失败: ` + failures.join('；') }
            } else {
                this.opError = '上传失败: ' + errMsg(e)
            }
        } finally {
            this.busy = false
            this.progress = null
            this.cancelRequested = false
            this.dragging = false
            this.uploadConflictDialog = null
            this.zone.run(() => this.sync())
        }
    }

    /**
     * Walk a local directory tree. Relative paths always use '/' so the remote layout
     * mirrors the local one. Symlinks and special files are skipped (counted in skipped).
     */
    private async walkLocalDir (
        localDir: string,
        relRoot: string,
        dirs: string[],
        files: { localPath: string, relativePath: string, size: number }[],
        skipped: { n: number },
        onSkipped: (n: number) => void,
    ): Promise<void> {
        dirs.push(relRoot)
        let items: fs.Dirent[]
        try {
            items = await fs.promises.readdir(localDir, { withFileTypes: true })
        } catch (e) {
            throw new Error(`无法读取本地目录 ${localDir}: ${errMsg(e)}`)
        }
        for (const it of items) {
            if (it.name === '.DS_Store') { continue }
            const lp = path.join(localDir, it.name)
            const rel = relRoot + '/' + it.name
            if (it.isSymbolicLink()) {
                skipped.n++
                onSkipped(1)
                continue
            }
            if (it.isDirectory()) {
                await this.walkLocalDir(lp, rel, dirs, files, skipped, onSkipped)
            } else if (it.isFile()) {
                let st: fs.Stats
                try {
                    st = await fs.promises.stat(lp)
                } catch {
                    skipped.n++
                    onSkipped(1)
                    continue
                }
                files.push({ localPath: lp, relativePath: rel, size: st.size })
            } else {
                skipped.n++
                onSkipped(1)
            }
        }
    }

    private pathForFile (f: File): string {
        try {
            // Electron >= 32 removed File.path; webUtils is the supported API.
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const electron = require('electron')
            if (electron?.webUtils?.getPathForFile) {
                const p = electron.webUtils.getPathForFile(f)
                if (p) { return p }
            }
        } catch { /* ignore */ }
        return (f as any).path || ''
    }

    private resolveRemoteStart (raw: string, home: string): string {
        const p = String(raw || '').trim()
        if (!p) { return '' }
        const h = home || '/'
        if (p === '~') { return h }
        if (p.startsWith('~/')) {
            return joinRemote(h, p.slice(2).replace(/^\/+/, ''))
        }
        if (p.startsWith('~')) {
            throw new Error('不支持 ~用户名 形式，请使用 ~ 或绝对路径')
        }
        if (p.startsWith('/')) { return path.posix.normalize(p) }
        // Relative paths are resolved against the remote home directory.
        return joinRemote(h, p)
    }

    /** After the remote shell is ready, enter the configured default directory (if any). */
    private async applyStartPath (fallback: string): Promise<void> {
        const eng = this.engine
        if (!eng) { return }
        const seq = this.startSeq
        const base = fallback || '/'
        let target = base
        let warning = ''
        const raw = String(this.cfg().remoteStartPath ?? '~').trim()
        if (raw) {
            try {
                let home = ''
                if (raw === '~' || raw.startsWith('~/') || !raw.startsWith('/')) {
                    const h = await eng.request('home', {}, 30000)
                    home = String(h?.home || '') || '/'
                }
                const resolved = this.resolveRemoteStart(raw, home)
                if (!resolved) { throw new Error('路径为空') }
                const st = await eng.request('stat', { path: resolved }, 60000)
                if (!st || !st.exists) { throw new Error('目录不存在') }
                if (!st.isDir) { throw new Error('不是目录') }
                target = resolved
            } catch (e) {
                warning = `默认路径不可用（${raw}）：${errMsg(e)}，已回到 ${base}`
            }
        }
        if (this.destroyed || this.engine !== eng || seq !== this.startSeq || this.cwd !== base) { return }
        this.cwd = target
        this.pathInput = target
        this.loading = true
        await this.loadDir(target).catch(() => { /* handled inside */ })
        if (warning && this.engine === eng && seq === this.startSeq) {
            this.opError = warning
            this.zone.run(() => this.sync())
        }
    }

    onTargetButton (): void {
        if (!this.connected || this.busy || this.switching || this.targetBusy) { return }
        this.openTargetDialog()
    }

    openTargetDialog (): void {
        if (!this.connected || this.busy || this.switching || this.targetBusy) { return }
        this.contextMenu = null
        this.targetDialogOpen = true
        this.targetError = ''
        // The last entry command is only a convenience on the login shell; when already
        // inside a target, start from an empty input so a nested entry is deliberate.
        if (this.targeted) {
            this.targetInput = ''
        } else if (!this.targetInput) {
            this.targetInput = this.targetCommand || ''
        }
        this.sync()
        setTimeout(() => this.focusDialogInput('.st-target-input'), 0)
    }

    cancelTargetDialog (): void {
        if (this.targetBusy) { return }
        this.targetDialogOpen = false
        this.targetError = ''
        this.sync()
    }

    onTargetInput (ev: Event): void {
        this.targetInput = (ev.target as HTMLInputElement).value
        if (this.targetError) {
            this.targetError = ''
            this.sync()
        }
    }

    async confirmTarget (): Promise<void> {
        const eng = this.engine
        const cmd = (this.targetInput || '').trim()
        if (!eng || !this.connected || this.busy || this.targetBusy) { return }
        if (!cmd) {
            this.targetError = '请输入进入目标的命令'
            this.sync()
            return
        }
        this.targetBusy = true
        this.targetError = ''
        this.targetInput = cmd
        this.contextMenu = null
        this.sync()
        try {
            await eng.request('enterTarget', { command: cmd }, 0)
            this.targetBusy = false
            this.targetDialogOpen = false
            this.sync()
        } catch (e) {
            // A typo, a wrong password or a command that exits immediately should be fixable
            // here without dropping the connection. Nothing is transferred while the dialog is open.
            this.targetBusy = false
            this.targetPromptDialog = null
            this.targetError = '进入失败: ' + errMsg(e)
            this.targetDialogOpen = true
            this.sync()
        }
    }

    async exitTarget (): Promise<void> {
        const eng = this.engine
        if (!eng || !this.targeted || this.busy || this.targetBusy) { return }
        this.targetBusy = true
        this.targetError = ''
        this.opError = ''
        this.contextMenu = null
        this.sync()
        try {
            await eng.request('exitTarget', {}, 0)
            this.targetBusy = false
            this.sync()
        } catch (e) {
            this.targetBusy = false
            if (this.status !== 'error') {
                this.opError = (this.targetDepth > 1 ? '返回上一层失败: ' : '退出容器失败: ') + errMsg(e)
            }
            this.sync()
        }
    }

    private onTargetPromptInput (ev: Event): void {
        if (!this.targetPromptDialog) { return }
        this.targetPromptDialog.input = (ev.target as HTMLInputElement).value
        if (this.targetPromptDialog.error) {
            this.targetPromptDialog.error = ''
            this.sync()
        }
    }

    submitTargetPrompt (): void {
        const d = this.targetPromptDialog
        const eng = this.engine
        if (!d || !eng || d.busy) { return }
        d.error = ''
        d.busy = true
        this.sync()
        try {
            eng.supplyTargetPassword(d.input)
        } catch (e) {
            d.busy = false
            d.error = errMsg(e)
            this.sync()
        }
    }

    cancelTargetPrompt (): void {
        if (!this.targetPromptDialog) { return }
        this.targetPromptDialog = null
        try { this.engine?.abortTargetEntry() } catch { /* ignore */ }
        this.sync()
    }

    quickCommands (): QuickCommand[] {
        const raw = this.cfg().quickCommands
        const list: QuickCommand[] = Array.isArray(raw) ? raw : DEFAULT_QUICK_COMMANDS
        return list
            .filter((q: any) => q && typeof q.name === 'string' && typeof q.command === 'string' && q.command.trim())
            .map((q: any) => ({
                name: q.name,
                command: q.command,
                confirm: !!q.confirm,
                timeoutMs: q.timeoutMs ? Number(q.timeoutMs) : undefined,
            }))
    }

    trackByResource (index: number, r: TransferResource): string {
        // resourceOptions is a getter that returns fresh objects on every change
        // detection cycle; keep the option DOM stable while the select is open.
        return String(r.index)
    }

    trackByQuick (index: number, q: QuickCommand): string {
        // quickCommands() rebuilds its array on every change detection cycle, so
        // without a stable identity Angular would recreate the buttons mid-click.
        return `${index}|${q.name}|${q.command}`
    }

    quickTarget (): 'panel' | 'terminal' {
        return this.cfg().quickCommandTarget === 'terminal' ? 'terminal' : 'panel'
    }

    canQuickCommand (): boolean {
        if (this.quickTarget() === 'terminal') {
            return !!(this.pane && typeof this.pane.sendInput === 'function')
        }
        return this.connected && !this.busy && !this.switching && !this.loading
    }

    openQuickMenu (): void {
        if (!this.canQuickCommand()) { return }
        this.contextMenu = null
        this.quickMenuOpen = true
        this.sync()
    }

    closeQuickMenu (): void {
        this.quickMenuOpen = false
        this.sync()
    }

    runQuickCommand (q: QuickCommand): void {
        if (!this.canQuickCommand()) { return }
        this.quickMenuOpen = false
        this.contextMenu = null
        if (q.confirm) {
            this.quickConfirm = { name: q.name, command: q.command, timeoutMs: q.timeoutMs }
            this.sync()
            return
        }
        void this.executeQuickCommand(q)
    }

    cancelQuickConfirm (): void {
        this.quickConfirm = null
        this.sync()
    }

    confirmQuickCommand (): void {
        const q = this.quickConfirm
        this.quickConfirm = null
        if (q) { void this.executeQuickCommand({ name: q.name, command: q.command, timeoutMs: q.timeoutMs }) }
    }

    closeQuickResult (): void {
        this.quickResult = null
        this.sync()
    }

    async copyQuickOutput (): Promise<void> {
        const text = this.quickResult?.output || ''
        if (!text) { return }
        let copied = false
        try {
            await navigator.clipboard.writeText(text)
            copied = true
        } catch { /* try Electron clipboard */ }
        if (!copied) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const electron = require('electron')
                electron.clipboard.writeText(text)
                copied = true
            } catch (e) {
                this.opError = '复制输出失败: ' + errMsg(e)
            }
        }
        if (copied) { this.lastMessage = '已复制命令输出' }
        this.sync()
    }

    private async executeQuickCommand (q: QuickCommand): Promise<void> {
        if (this.quickTarget() === 'terminal') {
            this.sendQuickCommandToTerminal(q)
            return
        }
        const eng = this.engine
        if (!eng || !this.connected || this.busy) { return }
        const cwd = this.cwd || '/'
        const timeoutMs = Math.max(1000, Math.min(3600000, Number(q.timeoutMs) || 60000))
        const maxBytes = 262144
        const token = 'QFT_RC_' + crypto.randomBytes(4).toString('hex') + '_'
        // Run in a subshell so `cd` and `exit` inside the command cannot disturb the
        // panel's shell; capture the exit status and cap the output at 256 KB.
        const inner = `( cd -- ${shellQuote(cwd)} && eval ${shellQuote(q.command)}; echo "${token}$?" ) 2>&1 | head -c ${maxBytes}`
        this.busy = true
        this.cancelRequested = false
        this.opError = ''
        this.contextMenu = null
        this.quickMenuOpen = false
        this.quickConfirm = null
        this.quickResult = null
        this.progress = { phase: 'exec', name: q.name, bytes: 0, total: 0, index: 0, count: 1 }
        this.lastMessage = `正在执行快捷命令：${q.name}...`
        this.zone.run(() => this.sync())
        const started = Date.now()
        try {
            const raw = String(await eng.request('exec', { cmd: inner, timeoutMs }, 0) ?? '')
            let exitCode: number | null = null
            let text = raw
            const m = raw.match(new RegExp(token + '(\\d+)'))
            if (m) {
                exitCode = Number(m[1])
                text = raw.replace(m[0], '')
            }
            text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\s+$/, '')
            const truncated = exitCode === null && raw.length >= maxBytes - 8
            this.quickResult = {
                name: q.name,
                command: q.command,
                cwd,
                output: text,
                error: '',
                exitCode,
                seconds: (Date.now() - started) / 1000,
                truncated,
            }
            this.lastMessage = `已执行快捷命令：${q.name}${exitCode !== null ? `（退出码 ${exitCode}）` : ''}`
        } catch (e) {
            if (this.cancelRequested || errMsg(e) === '已取消') {
                this.lastMessage = `已取消快捷命令：${q.name}`
            } else {
                if (errMsg(e) === '命令执行超时') {
                    try { eng.cancel('命令执行超时') } catch { /* ignore */ }
                }
                this.quickResult = {
                    name: q.name,
                    command: q.command,
                    cwd,
                    output: '',
                    error: '执行失败: ' + errMsg(e),
                    exitCode: null,
                    seconds: (Date.now() - started) / 1000,
                    truncated: false,
                }
                this.lastMessage = `快捷命令执行失败：${q.name}`
            }
        } finally {
            this.busy = false
            this.cancelRequested = false
            this.progress = null
            this.zone.run(() => this.sync())
        }
        if (this.connected && this.status === 'ready' && this.engine === eng) {
            await this.loadDir(cwd).catch(() => { /* handled */ })
        }
    }

    private sendQuickCommandToTerminal (q: QuickCommand): void {
        const pane: any = this.pane
        if (!pane || typeof pane.sendInput !== 'function') {
            this.opError = '当前终端不可用，无法发送快捷命令'
            this.lastMessage = `快捷命令执行失败：${q.name}`
            this.zone.run(() => this.sync())
            return
        }
        this.opError = ''
        this.contextMenu = null
        this.quickMenuOpen = false
        this.quickConfirm = null
        this.quickResult = null
        try {
            pane.sendInput(q.command + '\r')
        } catch (e) {
            this.opError = '发送命令到终端失败: ' + errMsg(e)
            this.lastMessage = `快捷命令执行失败：${q.name}`
            this.zone.run(() => this.sync())
            return
        }
        this.lastMessage = `已在当前终端执行快捷命令：${q.name}`
        this.zone.run(() => this.sync())
        // Give the terminal focus back so the output is visible and the user can keep typing.
        setTimeout(() => this.focusTerminal(), 0)
    }

    private focusTerminal (): void {
        const pane: any = this.pane
        if (!pane) { return }
        try {
            const top: any = this.app.activeTab
            if (top && typeof top.focus === 'function') {
                top.focus(pane)
            }
        } catch { /* ignore */ }
        try { pane.frontend?.focus?.() } catch { /* ignore */ }
    }

    formatSize (n: any): string {
        const v = Number(n || 0)
        if (!isFinite(v) || v <= 0) { return v === 0 ? '0 B' : '' }
        if (v < 1024) { return v + ' B' }
        if (v < 1024 * 1024) { return (v / 1024).toFixed(1) + ' KB' }
        if (v < 1024 * 1024 * 1024) { return (v / 1024 / 1024).toFixed(1) + ' MB' }
        return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    percent (): number {
        const p = this.progress
        if (!p) { return 0 }
        if (p.phase !== 'upload' && p.phase !== 'download') {
            return p.count ? Math.min(100, Math.max(0, Math.round(((p.index || 0) * 100) / p.count))) : 0
        }
        if (!p.total) { return 0 }
        return Math.min(100, Math.max(0, Math.round(p.bytes * 100 / p.total)))
    }
}
