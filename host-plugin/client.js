/**
 * dsh-remote-nodes — Web client half.
 *
 * Contributes three slot entries to the DSH Web GUI:
 *  - a sidebar entry (left column, after the shipped panels),
 *  - the global "remote nodes" management page in the main column,
 *  - a compact connection pill in the conversation composer dock that expands
 *    into the live state of the connected nodes,
 * plus an optional `@` input-trigger source that lists paired nodes as
 * `dsh-remote-node:` references. The source registers through the optional
 * `ctx.inputTriggers` service, so a page without that service still loads
 * the panel and the dock unchanged.
 *
 * All data and mutations go through the Host half's owner-only routes under
 * `/remote-nodes-admin`; this module never talks to a Windows node directly.
 *
 * Shipped as one lazy-CJS bundle: no imports beyond the page's shared module
 * table (react, react-dom), one injected stylesheet, no Harness UI package.
 */

window.__ModuleLoader__.load({
  id: 'dsh-remote-nodes',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const {
      useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
    } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'remote-nodes-ui'
    /** Main-panel key; the sidebar entry uses the same id. */
    const PANEL_ID = 'remote-nodes'
    /** Owner-only Host routes (see host-plugin/lib/admin-api.js). */
    const STATE_URL = '/remote-nodes-admin/state'
    const PAIR_BEGIN_URL = '/remote-nodes-admin/pair-begin'
    const RENAME_URL = '/remote-nodes-admin/rename'
    const DELETE_URL = '/remote-nodes-admin/delete'
    /** While any surface is mounted the state is polled at this cadence. */
    const POLL_MS = 4000
    /** Faster cadence while the pairing dialog waits for a device. */
    const FAST_POLL_MS = 1200
    /** Canonical mention scheme; the Host parses identity from `node_id` alone. */
    const NODE_REFERENCE_SCHEME = 'dsh-remote-node:'
    /** Candidate-source name; the native `@file`/`@session` source is "reference". */
    const INPUT_SOURCE_NAME = 'remote-nodes'

    // ---------------------------------------------------------------- locale

    const ZH = {
      'sidebar.label': '远程节点',
      'panel.title': '远程节点',
      'panel.subtitle': '管理通过反向连接接入本 DSH 的 Windows 电脑',
      'panel.addDevice': '添加设备',
      'panel.refresh': '刷新',
      'panel.summary': '已配对 {paired} · 在线 {online}',
      'panel.loading': '正在读取远程节点…',
      'panel.loadError': '无法读取远程节点状态',
      'panel.emptyTitle': '还没有配对设备',
      'panel.emptyDesc': '生成一次性配对码，在目标 Windows 电脑的托盘应用中输入即可接入。',
      'panel.rename': '重命名',
      'panel.delete': '删除设备',
      'panel.revokedHint': '该设备配对已失效，可删除该记录。',
      'panel.updatedAt': '更新于 {time}',
      'panel.retry': '重试',
      'status.online': '已连接',
      'status.offline': '离线',
      'status.revoked': '已吊销',
      'status.lastSeen': '最后在线 {time}',
      'status.neverConnected': '从未连接',
      'status.connectedFor': '已连接 {time}',
      'ref.section': '远程节点',
      'ref.description': '{status} · #{id}',
      'device.os': '系统',
      'device.app': '版本',
      'device.terminal': '终端',
      'device.nodeOutdated': '节点版本过低，终端功能不可用；请升级 Windows 节点',
      'device.nodeFeatureMissing': '需要升级节点：{features}',
      'pair.title': '添加设备',
      'pair.stepInstall': '在目标 Windows 电脑安装并启动 DSH Remote Node',
      'pair.stepUrl': '托盘图标右键 → 设置，确认服务器地址',
      'pair.stepCode': '在「配对码」中填入下面的 8 位配对码',
      'pair.codeLabel': '配对码',
      'pair.channelLabel': 'DSH 地址',
      'pair.channelHint': '托盘「设置 → 服务器地址」中填写的地址',
      'pair.waiting': '等待设备输入配对码…',
      'pair.remaining': '剩余 {time}',
      'pair.expired': '配对码已过期，请重新生成。',
      'pair.regenerate': '重新生成',
      'pair.generating': '正在生成配对码…',
      'pair.successTitle': '配对成功',
      'pair.successDesc': '「{name}」已接入本 DSH。',
      'pair.done': '完成',
      'rename.title': '重命名设备',
      'rename.label': '显示名称',
      'rename.placeholder': '例如：工作电脑',
      'rename.save': '保存',
      'delete.title': '删除设备',
      'delete.body': '删除「{name}」会立即断开该设备、作废其配对凭据，并从本 DSH 中移除该设备记录。该电脑必须重新配对才能再次接入。',
      'delete.confirm': '删除',
      'notice.renamed': '已重命名为「{name}」',
      'notice.deleted': '已删除「{name}」',
      'notice.failed': '操作失败：{message}',
      'dock.count': '已连接节点：{count}',
      'dock.title': '在线节点',
      'dock.total': '{online} / {paired}',
      'dock.empty': '当前没有在线节点',
      'dock.manage': '管理远程节点',
      'dock.lastActivity': '最近活动 {time}',
      'terminal.tabTitle': '远程终端',
      'terminal.guideTitle': '远程终端',
      'terminal.guideDesc': '打开远端 Windows 节点的独立多窗口终端',
      'terminal.chooseNode': '节点',
      'terminal.loading': '正在加载终端…',
      'terminal.connecting': '正在连接…',
      'terminal.error': '终端错误',
      'terminal.exited': '进程已退出',
      'terminal.noSession': '当前没有选中的会话',
      'terminal.disconnected': '连接已断开',
      'terminal.noNodes': '没有可用的节点；需要节点应用 1.3.0+ 和 Host 1.5.0+。',
      'terminal.nodeNeedsUpdate': '该节点需要升级到 1.3.0 才能使用侧栏终端。',
      'terminal.title': '终端',
      'activity.running': '任务运行中',
      'activity.runningCount': '任务运行中 · {count}',
      'activity.desktopBusy': '桌面接管中',
      'activity.queued': '排队 {count}',
      'activity.browser': '浏览器已连接',
      'activity.idle': '空闲',
      'activity.connected': '已连接',
      'time.justNow': '刚刚',
      'time.never': '从未',
      'time.secondsAgo': '{count} 秒前',
      'time.minutesAgo': '{count} 分钟前',
      'time.hoursAgo': '{count} 小时前',
      'time.daysAgo': '{count} 天前',
      'time.lessThanMinute': '不到 1 分钟',
      'time.minutes': '{count} 分钟',
      'time.hours': '{count} 小时',
      'time.days': '{count} 天',
      'error.unknown': '未知错误',
      'error.http': '请求失败（HTTP {status}）',
    }

    const EN = {
      'sidebar.label': 'Remote nodes',
      'panel.title': 'Remote nodes',
      'panel.subtitle': 'Manage the Windows computers paired to this DSH instance',
      'panel.addDevice': 'Add device',
      'panel.refresh': 'Refresh',
      'panel.summary': '{paired} paired · {online} online',
      'panel.loading': 'Loading remote nodes…',
      'panel.loadError': 'Could not load the remote node state',
      'panel.emptyTitle': 'No paired devices',
      'panel.emptyDesc': 'Generate a one-time pairing code and enter it in the tray app on the target Windows computer.',
      'panel.rename': 'Rename',
      'panel.delete': 'Delete device',
      'panel.revokedHint': 'This device pairing is invalid; the record can be deleted.',
      'panel.updatedAt': 'Updated {time}',
      'panel.retry': 'Retry',
      'status.online': 'Connected',
      'status.offline': 'Offline',
      'status.revoked': 'Revoked',
      'status.lastSeen': 'Last seen {time}',
      'status.neverConnected': 'Never connected',
      'status.connectedFor': 'Connected for {time}',
      'ref.section': 'Remote nodes',
      'ref.description': '{status} · #{id}',
      'device.os': 'OS',
      'device.app': 'Version',
      'device.terminal': 'Terminal',
      'device.nodeOutdated': 'Node version is too old; terminal features are unavailable. Update the Windows node.',
      'device.nodeFeatureMissing': 'Node update needed: {features}',
      'pair.title': 'Add device',
      'pair.stepInstall': 'Install and start DSH Remote Node on the target Windows computer',
      'pair.stepUrl': 'Right-click the tray icon → Settings, confirm the server address',
      'pair.stepCode': 'Enter the 8-character pairing code below',
      'pair.codeLabel': 'Pairing code',
      'pair.channelLabel': 'DSH address',
      'pair.channelHint': 'The server address in the tray app settings',
      'pair.waiting': 'Waiting for the device to enter the code…',
      'pair.remaining': '{time} left',
      'pair.expired': 'The pairing code expired; generate a new one.',
      'pair.regenerate': 'Generate new code',
      'pair.generating': 'Generating a pairing code…',
      'pair.successTitle': 'Paired',
      'pair.successDesc': '"{name}" is now connected to this DSH instance.',
      'pair.done': 'Done',
      'rename.title': 'Rename device',
      'rename.label': 'Display name',
      'rename.placeholder': 'For example: Work PC',
      'rename.save': 'Save',
      'delete.title': 'Delete device',
      'delete.body': 'Deleting "{name}" disconnects the device immediately, discards its pairing credential and removes the record from this DSH. The computer must be paired again to reconnect.',
      'delete.confirm': 'Delete',
      'notice.renamed': 'Renamed to "{name}"',
      'notice.deleted': 'Deleted "{name}"',
      'notice.failed': 'Action failed: {message}',
      'dock.count': 'Connected nodes: {count}',
      'dock.title': 'Online nodes',
      'dock.total': '{online} / {paired}',
      'dock.empty': 'No nodes are online right now',
      'dock.manage': 'Manage remote nodes',
      'dock.lastActivity': 'Last activity {time}',
      'terminal.tabTitle': 'Remote terminal',
      'terminal.guideTitle': 'Remote terminal',
      'terminal.guideDesc': 'Open an independent multi-window terminal on a remote Windows node',
      'terminal.chooseNode': 'Node',
      'terminal.loading': 'Loading terminal…',
      'terminal.connecting': 'Connecting…',
      'terminal.error': 'Terminal error',
      'terminal.exited': 'Process exited',
      'terminal.noSession': 'No active session',
      'terminal.disconnected': 'Disconnected',
      'terminal.noNodes': 'No usable nodes; node app 1.3.0+ and Host 1.5.0+ are required.',
      'terminal.nodeNeedsUpdate': 'This node must be upgraded to 1.3.0 before the sidebar terminal works.',
      'terminal.title': 'Terminal',
      'activity.running': 'Running a task',
      'activity.runningCount': 'Running · {count}',
      'activity.desktopBusy': 'Desktop in use',
      'activity.queued': 'Queued {count}',
      'activity.browser': 'Browser connected',
      'activity.idle': 'Idle',
      'activity.connected': 'Connected',
      'time.justNow': 'just now',
      'time.never': 'never',
      'time.secondsAgo': '{count}s ago',
      'time.minutesAgo': '{count}m ago',
      'time.hoursAgo': '{count}h ago',
      'time.daysAgo': '{count}d ago',
      'time.lessThanMinute': 'less than a minute',
      'time.minutes': '{count} min',
      'time.hours': '{count} h',
      'time.days': '{count} d',
      'error.unknown': 'Unknown error',
      'error.http': 'Request failed (HTTP {status})',
    }

    // ----------------------------------------------------------------- style

    const STYLE = `
.drn-page{display:flex;flex-direction:column;align-items:center;box-sizing:border-box;height:100%;padding:0 clamp(20px,4vw,48px);color:var(--dsw-alias-label-primary)}
.drn-page-scroll{flex:1;min-height:0;width:100%;max-width:960px;display:flex;flex-direction:column;gap:20px;padding:28px 0 48px;overflow-y:auto}
.drn-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.drn-title{margin:0;font-size:22px;font-weight:600;line-height:30px}
.drn-subtitle{margin:6px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.drn-head-actions{display:flex;gap:8px;flex:none;padding-top:2px}
.drn-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1;cursor:pointer;white-space:nowrap}
.drn-btn:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.drn-btn:disabled{opacity:.5;cursor:default}
.drn-btn:focus-visible,.drn-icon-btn:focus-visible,.drn-pill:focus-visible,.drn-pop-link:focus-visible,.drn-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.drn-btn-sm{height:28px;padding:0 10px;font-size:12px;border-radius:7px}
.drn-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff)}
.drn-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary))}
.drn-btn-danger{color:var(--dsw-alias-state-error-primary)}
.drn-btn-danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-bg-layer-2))}
.drn-summary{display:flex;align-items:center;gap:10px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);min-height:20px}
.drn-summary-spacer{flex:1}
.drn-updated{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.drn-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.drn-row{display:flex;align-items:center;gap:12px;padding:14px 16px}
.drn-row+.drn-row{border-top:1px solid var(--dsw-alias-border-l1)}
.drn-row[data-revoked='true']{opacity:.66}
.drn-row-icon{display:flex;flex:none;align-items:center;justify-content:center;width:36px;height:36px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.drn-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.drn-row-title{display:flex;align-items:center;gap:8px;min-width:0;font-size:14px;font-weight:500;line-height:20px}
.drn-row-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-row-id{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-row-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-row-actions{display:flex;align-items:center;gap:6px;flex:none}
.drn-state{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.drn-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.drn-dot[data-status='online']{background:var(--dsw-alias-state-success-primary)}
.drn-dot[data-status='revoked']{background:var(--dsw-alias-state-error-primary)}
.drn-tag{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;line-height:1;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.drn-tag[data-tone='success']{color:var(--dsw-alias-state-success-primary)}
.drn-tag[data-tone='warn']{color:var(--dsw-alias-state-warn-primary)}
.drn-tag[data-tone='error']{color:var(--dsw-alias-state-error-primary)}
.drn-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:52px 24px;text-align:center}
.drn-empty-icon{display:flex;align-items:center;justify-content:center;width:52px;height:52px;border-radius:14px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.drn-empty-title{margin:2px 0 0;font-size:15px;font-weight:600}
.drn-empty-desc{margin:0;max-width:420px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.drn-steps{margin:8px 0 4px;padding:0;list-style:none;display:flex;flex-direction:column;gap:8px;text-align:left}
.drn-step{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.drn-step-no{display:flex;flex:none;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-bg-layer-2);font-size:11px;color:var(--dsw-alias-label-secondary)}
.drn-notice{display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.drn-notice[data-tone='success']{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,var(--dsw-alias-border-l1))}
.drn-notice[data-tone='error']{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,var(--dsw-alias-border-l1))}
.drn-spinner{width:14px;height:14px;flex:none;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:drn-spin .8s linear infinite}
@keyframes drn-spin{to{transform:rotate(360deg)}}
.drn-loading{display:flex;align-items:center;gap:10px;padding:32px 4px;font-size:13px;color:var(--dsw-alias-label-secondary)}
.drn-input{box-sizing:border-box;width:100%;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.drn-field{display:flex;flex-direction:column;gap:6px}
.drn-field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.drn-modal-layer{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px}
.drn-modal-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32))}
.drn-modal{position:relative;-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);display:flex;flex-direction:column;box-sizing:border-box;width:min(460px,100%);max-height:calc(100vh - 48px);border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 16px 48px rgba(0,0,0,.24);color:var(--dsw-alias-label-primary);outline:none}
.drn-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 18px 0}
.drn-modal-title{margin:0;font-size:15px;font-weight:600;line-height:22px}
.drn-modal-body{display:flex;flex-direction:column;gap:12px;padding:14px 18px 18px;overflow-y:auto;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.drn-modal-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 18px 18px}
.drn-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.drn-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.drn-code-box{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.drn-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:26px;font-weight:600;letter-spacing:2px;color:var(--dsw-alias-label-primary)}
.drn-code-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.drn-inline{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:18px}
.drn-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.drn-success{display:flex;flex-direction:column;align-items:center;gap:10px;padding:10px 0 2px;text-align:center}
.drn-success-icon{display:flex;align-items:center;justify-content:center;width:46px;height:46px;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 18%,transparent);color:var(--dsw-alias-state-success-primary)}
.drn-success-title{font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.drn-success-desc{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.drn-dock-anchor{display:inline-flex;min-width:0;font-size:12px;line-height:20px}
.drn-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;min-width:0;height:22px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:inherit;white-space:nowrap;cursor:pointer}
.drn-pill:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-secondary)}
.drn-pill[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-secondary)}
.drn-pill svg{flex:none}
.drn-pill-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-popover{position:fixed;-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);z-index:1150;box-sizing:border-box;display:flex;flex-direction:column;padding:14px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 12px 32px rgba(0,0,0,.2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);outline:none}
.drn-pop-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font-weight:500;font-size:13px}
.drn-pop-count{font-weight:400;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.drn-pop-list{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow-y:auto;padding:6px 0}
.drn-pop-row{display:flex;gap:10px;padding:8px 0}
.drn-pop-row+.drn-pop-row{border-top:1px solid var(--dsw-alias-border-l1)}
.drn-pop-icon{display:flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);margin-top:1px}
.drn-pop-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.drn-pop-name{font-size:13px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-pop-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drn-pop-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:3px}
.drn-pop-empty{padding:14px 0 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.drn-pop-foot{display:flex;justify-content:flex-end;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.drn-pop-link{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-link);font:inherit;font-size:12px;cursor:pointer}
.drn-pop-link:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.drn-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (max-width:640px){.drn-head{flex-direction:column;align-items:stretch}.drn-row{flex-wrap:wrap}.drn-row-actions{margin-left:48px}}
.drn-term-root{display:flex;flex-direction:column;height:100%;min-height:0;background:#111317;color:#d6d8dc}
.drn-term-body{position:relative;flex:1;min-height:0;display:flex}
.drn-term-guide{position:relative;box-sizing:border-box;display:flex;align-items:center;gap:14px;width:100%;min-height:56px;padding:14px 20px;overflow:visible;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
@media (hover:hover){.drn-term-guide:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.drn-term-guide-main{position:absolute;inset:0;z-index:1;width:100%;height:100%;padding:0;border:0;border-radius:0;background:transparent;cursor:pointer}
.drn-term-guide-main:disabled{cursor:default}
.drn-term-guide-main:focus-visible{outline-offset:-2px}
.drn-term-guide-icon{position:relative;z-index:2;display:flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;color:var(--dsw-alias-label-secondary);pointer-events:none}
.drn-term-guide-text{position:relative;z-index:2;display:flex;flex:1;flex-direction:column;gap:3px;min-width:0;pointer-events:none}
.drn-term-guide-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.drn-term-guide-title{overflow:hidden;flex:0 1 auto;min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.drn-term-guide-desc{overflow:hidden;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.drn-term-guide-trigger{position:relative;z-index:4;display:inline-flex;align-items:center;gap:3px;max-width:140px;height:20px;padding:0 4px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:1;cursor:pointer;pointer-events:auto}
.drn-term-guide-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.drn-term-guide-node-name{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.drn-term-guide-chevron{font-size:10px;line-height:1}
.drn-term-guide-menu{position:absolute;z-index:5;right:16px;top:calc(100% + 6px);min-width:190px;max-height:260px;overflow-y:auto;padding:4px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);box-shadow:0 8px 24px #0006}
.drn-term-guide-menu-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:28px;padding:4px 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.4;text-align:left;cursor:pointer}
.drn-term-guide-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.drn-term-guide-menu-item:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.drn-term-guide-menu-label{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.drn-term-guide-menu-state{color:var(--dsw-alias-link);font-size:11px}
.drn-term-guide-menu-note{color:var(--dsw-alias-label-tertiary);font-size:10px}
.drn-term-guide-menu-empty{padding:8px;color:var(--dsw-alias-label-tertiary);font-size:12px}
.drn-term-stage{flex:1;min-height:0;padding:3px;overflow:hidden}
.drn-term-stage .xterm{height:100%}
.drn-term-stage .xterm-viewport{background:#111317!important}
.drn-term-overlay{position:absolute;inset:0;display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;background:#111317e6;font-size:12px;color:#aeb3bc;overflow:auto}
.drn-term-overlay p{margin:0}
`

    // --------------------------------------------------------------- helpers

    /** Whether a state snapshot has any paired (not revoked) device. */
    function pairedNodes(data) {
      return (data?.nodes ?? []).filter(node => node.revoked !== true)
    }

    /** Paired devices that are connected right now. */
    function onlineNodes(data) {
      return pairedNodes(data).filter(node => node.online === true)
    }

    /** Relative time text from a millisecond timestamp. */
    function relativeTime(t, timestamp, now) {
      if (typeof timestamp !== 'number' || timestamp <= 0) return t('time.never')
      const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
      if (seconds < 5) return t('time.justNow')
      if (seconds < 60) return t('time.secondsAgo', { count: seconds })
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return t('time.minutesAgo', { count: minutes })
      const hours = Math.round(minutes / 60)
      if (hours < 24) return t('time.hoursAgo', { count: hours })
      return t('time.daysAgo', { count: Math.round(hours / 24) })
    }

    /** Elapsed duration text from a millisecond difference. */
    function elapsedText(t, ms) {
      const seconds = Math.max(0, Math.round(ms / 1000))
      if (seconds < 60) return t('time.lessThanMinute')
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return t('time.minutes', { count: minutes })
      const hours = Math.round(minutes / 60)
      if (hours < 24) return t('time.hours', { count: hours })
      return t('time.days', { count: Math.round(hours / 24) })
    }

    /** Clock text for a countdown in milliseconds. */
    function countdownText(ms) {
      const total = Math.max(0, Math.floor(ms / 1000))
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return `${minutes}:${String(seconds).padStart(2, '0')}`
    }

    /** The activity tags of one connected node, as `{ label, tone }`. */
    function activityTags(t, node) {
      const tags = []
      const desktopBusy = node.desktop_busy === true || node.state === 'desktop_busy'
      const running = typeof node.running === 'number' ? node.running : 0
      if (desktopBusy) {
        tags.push({ label: t('activity.desktopBusy'), tone: 'warn' })
      } else if (running > 0 || node.state === 'running') {
        tags.push({ label: running > 0 ? t('activity.runningCount', { count: running }) : t('activity.running'), tone: 'success' })
      } else {
        tags.push({ label: t('activity.idle'), tone: 'idle' })
      }
      const queued = typeof node.queued === 'number' ? node.queued : 0
      if (queued > 0) tags.push({ label: t('activity.queued', { count: queued }), tone: 'warn' })
      if (node.browser?.extension_connected === true) tags.push({ label: t('activity.browser'), tone: 'success' })
      return tags
    }

    /** Status key and text of one node row. */
    function nodeStatus(t, node) {
      if (node.revoked === true) return { key: 'revoked', text: t('status.revoked') }
      if (node.online === true) return { key: 'online', text: t('status.online') }
      return { key: 'offline', text: t('status.offline') }
    }

    /** Short terminal label for a node row, or an empty string. */
    function terminalText(node) {
      const terminal = node?.terminal
      if (terminal === null || typeof terminal !== 'object' || typeof terminal.type !== 'string') return ''
      const version = typeof terminal.version === 'string' && terminal.version.length > 0
        ? ` ${terminal.version}`
        : ''
      return `${terminal.type}${version}`
    }

    /** Upgrade warning for a node below the terminal feature floor, or null. */
    function compatibilityWarning(t, node) {
      const compatibility = node?.compatibility
      if (compatibility === null || typeof compatibility !== 'object') return null
      if (compatibility.supported === false) return t('device.nodeOutdated')
      const unsupported = Array.isArray(compatibility.unsupported_features)
        ? compatibility.unsupported_features
          .filter(entry => entry?.reason !== 'host_feature_unavailable')
          .map(entry => entry?.feature)
          .filter(feature => typeof feature === 'string' && feature.length > 0)
        : []
      if (unsupported.length === 0) return null
      return t('device.nodeFeatureMissing', { features: unsupported.join(', ') })
    }

    /** One node row from a state snapshot, if the row still exists. */
    function findNode(data, nodeId) {
      return (data?.nodes ?? []).find(node => node.node_id === nodeId)
    }

    /**
     * Escape a display label for the canonical mention token
     * `@[label](dsh-remote-node:<node_id>)`. This matches the Host's
     * `lib/node-refs.js` encoding: a backslash escapes the next character, so
     * only `\` and the label-closing `]` need escaping.
     */
    function escapeMentionLabel(label) {
      return String(label).replace(/[\\\]]/g, character => `\\${character}`)
    }

    /** Canonical mention token for one node; identity is always the node id. */
    function nodeMention(nodeId, label) {
      return `@[${escapeMentionLabel(label)}](${NODE_REFERENCE_SCHEME}${nodeId})`
    }

    /** Last 8 characters of a node id, enough to tell same-named nodes apart. */
    function shortNodeId(nodeId) {
      return nodeId.length > 8 ? nodeId.slice(-8) : nodeId
    }

    /**
     * Paired nodes in menu order: online first, original snapshot order within
     * each group. The original index keeps the list from jumping between
     * refreshes.
     */
    function menuNodes(data) {
      return pairedNodes(data)
        .map((node, index) => ({ node, index }))
        .sort((left, right) =>
          (Number(right.node.online === true) - Number(left.node.online === true)) || left.index - right.index)
        .map(entry => entry.node)
    }

    /** Case-insensitive query match against the display name and the node id. */
    function nodeMatchesQuery(node, query) {
      if (query.length === 0) return true
      const needle = query.toLowerCase()
      const name = typeof node.name === 'string' ? node.name : ''
      return name.toLowerCase().includes(needle) || node.node_id.toLowerCase().includes(needle)
    }

    /** Absolute channel URL shown in the pairing dialog. */
    function channelUrl(channelPath) {
      const path = typeof channelPath === 'string' && channelPath.length > 0 ? channelPath : '/remote-nodes/channel'
      try {
        if (window.location.protocol !== 'https:' && window.location.protocol !== 'http:') return path
        const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        return `${scheme}//${window.location.host}${path}`
      } catch {
        return path
      }
    }

    /** Copy text through the async clipboard, with a hidden-textarea fallback. */
    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        try {
          const area = document.createElement('textarea')
          area.value = text
          area.setAttribute('readonly', '')
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          const ok = document.execCommand('copy')
          area.remove()
          return ok
        } catch {
          return false
        }
      }
    }

    /** POST one console operation; throws an Error carrying `code`. */
    async function postOperation(url, body) {
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const error = new Error(payload?.message ?? `HTTP ${response.status}`)
        error.code = payload?.code ?? 'http_error'
        error.status = response.status
        throw error
      }
      return payload
    }

    // ----------------------------------------------------------------- store

    /**
     * One shared console store for the panel and the dock: a single poller,
     * one cached snapshot, and the three mutations.
     */
    function createConsoleStore() {
      let snapshot = Object.freeze({ data: null, error: null, updatedAt: 0 })
      const listeners = new Set()
      let inFlight = null
      let disposed = false
      let pollTimer = null
      let fastTimer = null
      let retained = 0
      let fastRetained = 0

      function emit(next) {
        if (disposed) return
        snapshot = Object.freeze(next)
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // One crashing subscriber must not strand the others.
          }
        }
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      function getSnapshot() {
        return snapshot
      }

      function refresh() {
        if (inFlight !== null) return inFlight
        inFlight = (async () => {
          try {
            const response = await fetch(STATE_URL, {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) {
              let message = `HTTP ${response.status}`
              try {
                const body = await response.json()
                if (body?.message) message = body.message
              } catch {
                // Keep the status text.
              }
              const error = new Error(message)
              error.code = 'http_error'
              error.status = response.status
              throw error
            }
            const data = await response.json()
            emit({ data, error: null, updatedAt: Date.now() })
            return data
          } catch (error) {
            emit({ data: snapshot.data, error: { message: error?.message ?? String(error) }, updatedAt: snapshot.updatedAt })
            return null
          } finally {
            inFlight = null
          }
        })()
        return inFlight
      }

      function startPolling() {
        if (pollTimer !== null) return
        void refresh()
        pollTimer = setInterval(() => {
          if (!document.hidden) void refresh()
        }, POLL_MS)
        document.addEventListener('visibilitychange', onVisibility)
      }

      function stopPolling() {
        if (pollTimer !== null) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        document.removeEventListener('visibilitychange', onVisibility)
      }

      function onVisibility() {
        if (!document.hidden) void refresh()
      }

      function startFast() {
        if (fastTimer !== null) return
        void refresh()
        fastTimer = setInterval(() => {
          if (!document.hidden) void refresh()
        }, FAST_POLL_MS)
      }

      function stopFast() {
        if (fastTimer !== null) {
          clearInterval(fastTimer)
          fastTimer = null
        }
      }

      /** Keep the shared poller alive while a surface is mounted. */
      function retain() {
        retained += 1
        if (retained === 1) startPolling()
        return () => {
          retained = Math.max(0, retained - 1)
          if (retained === 0) stopPolling()
        }
      }

      /** Poll faster while the pairing dialog waits for a device. */
      function retainFast() {
        fastRetained += 1
        if (fastRetained === 1) startFast()
        return () => {
          fastRetained = Math.max(0, fastRetained - 1)
          if (fastRetained === 0) stopFast()
        }
      }

      async function mutate(url, body) {
        const result = await postOperation(url, body)
        void refresh()
        return result
      }

      return {
        subscribe,
        getSnapshot,
        refresh,
        retain,
        retainFast,
        dispose() {
          disposed = true
          stopPolling()
          stopFast()
          listeners.clear()
        },
        actions: {
          pairBegin: () => mutate(PAIR_BEGIN_URL, {}),
          rename: (nodeId, name) => mutate(RENAME_URL, { node_id: nodeId, name }),
          deleteDevice: nodeId => mutate(DELETE_URL, { node_id: nodeId }),
        },
      }
    }

    // ------------------------------------------------------- input trigger

    /**
     * The optional `@` trigger source. Candidates come from the shared console
     * store's snapshot (paired, not revoked, online first) and read the same
     * owner-only state route the panel polls; this source never opens a node
     * connection. A pick inserts the canonical node mention and stores only
     * the node id as `ref`; the display name is shown by the chip.
     */
    function createNodeSource(t, store) {
      /** Current label for a node; the node id when the row is gone. */
      const labelOf = nodeId => findNode(store.getSnapshot().data, nodeId)?.name ?? null

      return {
        trigger: '@',
        name: INPUT_SOURCE_NAME,
        // After the native `@file`/`@session` group; the section title carries
        // the localized group label instead of the untranslated source name.
        order: 10,
        showGroupTitle: false,
        async candidates(_session, request) {
          const snapshot = store.getSnapshot()
          if (snapshot.data === null || Date.now() - snapshot.updatedAt >= POLL_MS) {
            // First open or a stale snapshot: read the owner state route once
            // so the menu reflects the current connections. The shared store
            // deduplicates concurrent refreshes.
            await store.refresh()
          }
          if (request.signal?.aborted === true) return []
          const query = request.query.trim()
          return menuNodes(store.getSnapshot().data)
            .filter(node => nodeMatchesQuery(node, query))
            .map(node => {
              const label = node.name ?? node.node_id
              return {
                name: node.node_id,
                label,
                description: t('ref.description', {
                  status: nodeStatus(t, node).text,
                  id: shortNodeId(node.node_id),
                }),
                icon: IconMonitor,
                section: t('ref.section'),
                value: node.node_id,
              }
            })
        },
        onPick({ candidate }) {
          const nodeId = candidate.value ?? candidate.name
          const label = labelOf(nodeId) ?? candidate.label ?? nodeId
          return {
            insert: {
              source: INPUT_SOURCE_NAME,
              ref: nodeId,
              label,
              clipboardText: nodeMention(nodeId, label),
            },
          }
        },
        codec: {
          // Both projections are the Host's canonical mention; the label is
          // display-only and never participates in identity.
          clipboardText: ref => nodeMention(ref, labelOf(ref) ?? ref),
          serialize: ref => Promise.resolve(nodeMention(ref, labelOf(ref) ?? ref)),
        },
      }
    }

    // ----------------------------------------------------------------- atoms

    /** Monitor glyph: the sidebar entry and device rows. */
    function IconMonitor({ size = 16, strokeWidth = 1.4 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('rect', { x: 1.7, y: 2.4, width: 12.6, height: 8.4, rx: 1.6 }),
        h('path', { d: 'M5.4 13.6h5.2M8 10.8v2.8' }),
        h('circle', { cx: 13.1, cy: 2.6, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      )
    }

    /** Small right arrow. */
    function IconArrowRight({ size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, h('path', { d: 'M3 8h9.2M8.6 4.2 12.4 8l-3.8 3.8' }))
    }

    /** Close glyph. */
    function IconClose({ size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': 'true',
      }, h('path', { d: 'm4 4 8 8M12 4l-8 8' }))
    }

    /** Check glyph. */
    function IconCheck({ size = 22 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, h('path', { d: 'm3.2 8.4 3.2 3.2 6.4-7' }))
    }

    /** Plus glyph. */
    function IconPlus({ size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': 'true',
      }, h('path', { d: 'M8 3.2v9.6M3.2 8h9.6' }))
    }

    /** A small label chip. */
    function Tag({ tone = 'neutral', children }) {
      return h('span', { className: 'drn-tag', 'data-tone': tone }, children)
    }

    /** One inline step row used by the empty state and the pairing dialog. */
    function Step({ index, children }) {
      return h('li', { className: 'drn-step' },
        h('span', { className: 'drn-step-no' }, String(index)),
        h('span', null, children))
    }

    /** Owner-drawn modal: mask, Escape close, focus move and restore. */
    function Modal({ title, onClose, children, footer, t }) {
      const titleId = useId()
      const cardRef = useRef(null)
      useEffect(() => {
        const previous = document.activeElement
        const timer = setTimeout(() => {
          const card = cardRef.current
          if (!card) return
          const focusable = card.querySelector('[data-autofocus]') ?? card
          focusable.focus?.()
        }, 0)
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab' || !cardRef.current) return
          const focusable = [...cardRef.current.querySelectorAll(
            'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
          )]
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('keydown', onKeyDown, true)
          try {
            previous?.focus?.()
          } catch {
            // The invoker may be gone after a state change.
          }
        }
      }, [onClose])
      return createPortal(h('div', { className: 'drn-modal-layer' },
        h('div', {
          className: 'drn-modal-mask',
          onClick: event => {
            if (event.target === event.currentTarget) onClose()
          },
        }),
        h('div', {
          className: 'drn-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          tabIndex: -1,
          ref: cardRef,
        },
          h('div', { className: 'drn-modal-head' },
            h('h2', { className: 'drn-modal-title', id: titleId }, title),
            h('button', { className: 'drn-icon-btn', type: 'button', 'aria-label': t('close'), onClick: onClose }, h(IconClose, null))),
          h('div', { className: 'drn-modal-body' }, children),
          footer === undefined ? null : h('div', { className: 'drn-modal-foot' }, footer)),
      ), document.body)
    }

    // -------------------------------------------------------------- panel UI

    /** Sidebar entry glyph. */
    function PanelIcon({ size }) {
      return h(IconMonitor, { size })
    }

    /** The global management page. */
    function RemoteNodesPanel({ t, store }) {
      useRetain(store)
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const [dialog, setDialog] = useState(null)
      const [notice, setNotice] = useState(null)
      const data = snapshot.data
      const paired = pairedNodes(data)
      const online = onlineNodes(data)
      const now = data?.now_ms ?? Date.now()

      useEffect(() => {
        if (notice === null) return
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      const reportFailure = useCallback(error => {
        setNotice({ tone: 'error', text: t('notice.failed', { message: error?.message ?? t('error.unknown') }) })
      }, [t])

      const rows = (data?.nodes ?? []).map(node => {
        const status = nodeStatus(t, node)
        const meta = [node.os, node.app, terminalText(node)].filter(value => typeof value === 'string' && value.length > 0).join(' · ')
        const warning = compatibilityWarning(t, node)
        let detail
        if (status.key === 'online') {
          detail = node.connected_at_ms
            ? t('status.connectedFor', { time: elapsedText(t, now - node.connected_at_ms) })
            : t('status.online')
        } else if (status.key === 'revoked') {
          detail = t('panel.revokedHint')
        } else {
          detail = node.last_seen_ms ? t('status.lastSeen', { time: relativeTime(t, node.last_seen_ms, now) }) : t('status.neverConnected')
        }
        return h('div', { className: 'drn-row', key: node.node_id, 'data-revoked': node.revoked === true ? 'true' : 'false' },
          h('span', { className: 'drn-row-icon' }, h(IconMonitor, { size: 20 })),
          h('div', { className: 'drn-row-main' },
            h('div', { className: 'drn-row-title' },
              h('span', { className: 'drn-dot', 'data-status': status.key, title: status.text }),
              h('span', { className: 'drn-row-name', title: node.name }, node.name ?? node.node_id)),
            h('div', { className: 'drn-row-meta' }, detail),
            h('div', { className: 'drn-row-meta' },
              meta.length > 0 ? meta : t('unknown'),
              h('span', { className: 'drn-row-id', style: { marginLeft: 10 } }, node.node_id)),
            warning === null
              ? null
              : h('div', { className: 'drn-row-meta', style: { color: 'var(--dsw-alias-label-warning, #b45309)' } }, warning)),
          h('div', { className: 'drn-row-actions' },
            node.revoked === true ? h(Tag, { tone: 'error' }, t('status.revoked')) : null,
            node.revoked === true
              ? null
              : h('button', {
                key: 'rename',
                className: 'drn-btn drn-btn-sm',
                type: 'button',
                onClick: () => setDialog({ kind: 'rename', node }),
              }, t('panel.rename')),
            h('button', {
              key: 'delete',
              className: 'drn-btn drn-btn-sm drn-btn-danger',
              type: 'button',
              onClick: () => setDialog({ kind: 'delete', node }),
            }, t('panel.delete'))))
      })

      let body
      if (data === null && snapshot.error === null) {
        body = h('div', { className: 'drn-card' },
          h('div', { className: 'drn-loading' }, h('span', { className: 'drn-spinner' }), t('panel.loading')))
      } else if (data === null) {
        body = h('div', { className: 'drn-card' },
          h('div', { className: 'drn-empty' },
            h('p', { className: 'drn-empty-title' }, t('panel.loadError')),
            h('p', { className: 'drn-empty-desc' }, snapshot.error.message),
            h('button', {
              className: 'drn-btn',
              type: 'button',
              onClick: () => { void store.refresh() },
            }, t('panel.retry'))))
      } else if (rows.length === 0) {
        body = h('div', { className: 'drn-card' },
          h('div', { className: 'drn-empty' },
            h('span', { className: 'drn-empty-icon' }, h(IconMonitor, { size: 26 })),
            h('p', { className: 'drn-empty-title' }, t('panel.emptyTitle')),
            h('p', { className: 'drn-empty-desc' }, t('panel.emptyDesc')),
            h('ol', { className: 'drn-steps' },
              h(Step, { index: 1 }, t('pair.stepInstall')),
              h(Step, { index: 2 }, t('pair.stepUrl')),
              h(Step, { index: 3 }, t('pair.stepCode'))),
            h('button', {
              className: 'drn-btn drn-btn-primary',
              type: 'button',
              onClick: () => setDialog({ kind: 'pair' }),
            }, h(IconPlus, null), t('panel.addDevice')),
            h('button', {
              className: 'drn-btn',
              type: 'button',
              onClick: () => { void store.refresh() },
            }, t('panel.refresh'))))
      } else {
        body = h('div', { className: 'drn-card' }, rows)
      }

      return h('div', { className: 'drn-page' },
        h('div', { className: 'drn-page-scroll' },
          h('header', { className: 'drn-head' },
            h('div', null,
              h('h1', { className: 'drn-title' }, t('panel.title')),
              h('p', { className: 'drn-subtitle' }, t('panel.subtitle'))),
            h('div', { className: 'drn-head-actions' },
              h('button', {
                className: 'drn-btn',
                type: 'button',
                onClick: () => { void store.refresh() },
              }, t('panel.refresh')),
              h('button', {
                className: 'drn-btn drn-btn-primary',
                type: 'button',
                onClick: () => setDialog({ kind: 'pair' }),
              }, h(IconPlus, null), t('panel.addDevice')))),
          h('div', { className: 'drn-summary' },
            t('panel.summary', { paired: paired.length, online: online.length }),
            h('span', { className: 'drn-summary-spacer' }),
            data === null ? null : h('span', { className: 'drn-updated' },
              t('panel.updatedAt', { time: relativeTime(t, snapshot.updatedAt, Date.now()) }))),
          notice === null ? null : h('div', { className: 'drn-notice', 'data-tone': notice.tone },
            h('span', null, notice.text),
            h('button', {
              className: 'drn-icon-btn',
              type: 'button',
              'aria-label': t('close'),
              onClick: () => setNotice(null),
            }, h(IconClose, { size: 12 }))),
          snapshot.error !== null && data !== null
            ? h('div', { className: 'drn-notice', 'data-tone': 'error' }, t('notice.failed', { message: snapshot.error.message }))
            : null,
          body),
        dialog === null || dialog.kind !== 'pair'
          ? null
          : h(PairDialog, {
            t,
            store,
            onClose: () => setDialog(null),
          }),
        dialog === null || dialog.kind !== 'rename'
          ? null
          : h(RenameDialog, {
            t,
            store,
            node: dialog.node,
            onClose: () => setDialog(null),
            onDone: name => {
              setDialog(null)
              setNotice({ tone: 'success', text: t('notice.renamed', { name }) })
            },
            onError: reportFailure,
          }),
        dialog === null || dialog.kind !== 'delete'
          ? null
          : h(DeleteDialog, {
            t,
            store,
            node: dialog.node,
            onClose: () => setDialog(null),
            onDone: name => {
              setDialog(null)
              setNotice({ tone: 'success', text: t('notice.deleted', { name }) })
            },
            onError: reportFailure,
          }))
    }

    /** Keep one surface alive against the shared poller. */
    function useRetain(store) {
      useEffect(() => store.retain(), [store])
    }

    /** The pairing dialog: issues one code and waits for a device to consume it. */
    function PairDialog({ t, store, onClose }) {
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const [pairing, setPairing] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(true)
      const [copied, setCopied] = useState(null)
      const [now, setNow] = useState(Date.now())
      const baselineRef = useRef(null)
      const startedAtRef = useRef(0)
      const dataRef = useRef(snapshot.data)
      dataRef.current = snapshot.data

      const generate = useCallback(async () => {
        setBusy(true)
        setError(null)
        setPairing(null)
        setCopied(null)
        baselineRef.current = new Set((dataRef.current?.nodes ?? []).map(node => node.node_id))
        startedAtRef.current = Date.now()
        try {
          const result = await store.actions.pairBegin()
          setPairing(result)
        } catch (failure) {
          setError(failure?.message ?? t('error.unknown'))
        } finally {
          setBusy(false)
        }
      }, [store, t])

      useEffect(() => {
        void generate()
      }, [generate])

      useEffect(() => {
        const releaseFast = store.retainFast()
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => {
          releaseFast()
          clearInterval(timer)
        }
      }, [store])

      useEffect(() => {
        if (copied === null) return
        const timer = setTimeout(() => setCopied(null), 1800)
        return () => clearTimeout(timer)
      }, [copied])

      const activePairings = snapshot.data?.pairings ?? []
      const consumed = pairing !== null && !activePairings.some(entry => entry.code === pairing.pairing_code)
      const pairedNode = useMemo(() => {
        if (!consumed) return null
        const baseline = baselineRef.current ?? new Set()
        const candidates = (snapshot.data?.nodes ?? [])
          .filter(node => !baseline.has(node.node_id) && !node.revoked)
          .sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0))
        return candidates[0] ?? null
      }, [consumed, snapshot.data])
      const expired = pairing !== null && !consumed && now >= pairing.expires_at_ms
      const channel = pairing?.channel_path ?? dataRef.current?.channel_path ?? '/remote-nodes/channel'

      if (pairedNode !== null) {
        return h(Modal, {
          t,
          title: t('pair.successTitle'),
          onClose,
          footer: h('button', { className: 'drn-btn drn-btn-primary', type: 'button', onClick: onClose, 'data-autofocus': true }, t('pair.done')),
        },
          h('div', { className: 'drn-success' },
            h('span', { className: 'drn-success-icon' }, h(IconCheck, null)),
            h('p', { className: 'drn-success-title' }, t('pair.successTitle')),
            h('p', { className: 'drn-success-desc' }, t('pair.successDesc', { name: pairedNode.name ?? pairedNode.node_id }))))
      }

      const copyCode = async () => {
        if (pairing === null) return
        if (await copyText(pairing.pairing_code)) setCopied('code')
      }
      const copyChannel = async () => {
        if (await copyText(channelUrl(channel))) setCopied('channel')
      }

      return h(Modal, {
        t,
        title: t('pair.title'),
        onClose,
        footer: [
          h('button', { key: 'close', className: 'drn-btn', type: 'button', onClick: onClose }, t('cancel')),
          h('button', {
            key: 'regen',
            className: 'drn-btn',
            type: 'button',
            disabled: busy,
            onClick: () => { void generate() },
          }, t('pair.regenerate')),
        ],
      },
        h('ol', { className: 'drn-steps' },
          h(Step, { index: 1 }, t('pair.stepInstall')),
          h(Step, { index: 2 }, t('pair.stepUrl')),
          h(Step, { index: 3 }, t('pair.stepCode'))),
        h('div', { className: 'drn-inline' },
          h('div', { style: { minWidth: 0 } },
            h('div', null, t('pair.channelLabel')),
            h('div', { className: 'drn-mono', title: channelUrl(channel) }, channelUrl(channel))),
          h('button', {
            className: 'drn-btn drn-btn-sm',
            type: 'button',
            onClick: () => { void copyChannel() },
          }, copied === 'channel' ? t('copied') : t('copy'))),
        busy
          ? h('div', { className: 'drn-loading' }, h('span', { className: 'drn-spinner' }), t('pair.generating'))
          : error !== null
            ? h('div', { className: 'drn-notice', 'data-tone': 'error' }, error)
            : pairing === null
              ? null
              : h('div', null,
                h('div', { className: 'drn-code-box' },
                  h('div', null,
                    h('div', { className: 'drn-code-meta' }, t('pair.codeLabel')),
                    h('div', { className: 'drn-code' }, pairing.pairing_code)),
                  h('button', {
                    className: 'drn-btn drn-btn-sm',
                    type: 'button',
                    onClick: () => { void copyCode() },
                  }, copied === 'code' ? t('copied') : t('copy'))),
                h('div', { className: 'drn-code-meta', style: { marginTop: 8 } },
                  expired ? t('pair.expired') : t('pair.waiting')),
                expired || consumed ? null : h('div', { className: 'drn-code-meta' },
                  t('pair.remaining', { time: countdownText(pairing.expires_at_ms - now) }))))
    }

    /** Rename dialog. */
    function RenameDialog({ t, store, node, onClose, onDone, onError }) {
      const [name, setName] = useState(node.name ?? '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const submit = async event => {
        event?.preventDefault?.()
        const cleaned = name.trim()
        if (cleaned.length === 0) return
        setBusy(true)
        setError(null)
        try {
          const result = await store.actions.rename(node.node_id, cleaned)
          onDone(result?.name ?? cleaned)
        } catch (failure) {
          setError(failure?.message ?? t('error.unknown'))
          onError?.(failure)
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, {
        t,
        title: t('rename.title'),
        onClose,
        footer: [
          h('button', { key: 'cancel', className: 'drn-btn', type: 'button', onClick: onClose }, t('cancel')),
          h('button', {
            key: 'save',
            className: 'drn-btn drn-btn-primary',
            type: 'submit',
            form: 'drn-rename-form',
            disabled: busy || name.trim().length === 0,
          }, t('rename.save')),
        ],
      },
        h('form', { id: 'drn-rename-form', onSubmit: submit, className: 'drn-field' },
          h('label', { className: 'drn-field-label', htmlFor: 'drn-rename-input' }, t('rename.label')),
          h('input', {
            id: 'drn-rename-input',
            className: 'drn-input',
            value: name,
            maxLength: 128,
            placeholder: t('rename.placeholder'),
            'data-autofocus': true,
            onChange: event => setName(event.target.value),
          })),
        error === null ? null : h('div', { className: 'drn-notice', 'data-tone': 'error' }, error))
    }

    /** Delete confirmation dialog: deletes the pairing, credential and row. */
    function DeleteDialog({ t, store, node, onClose, onDone, onError }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const confirm = async () => {
        setBusy(true)
        setError(null)
        try {
          await store.actions.deleteDevice(node.node_id)
          onDone(node.name ?? node.node_id)
        } catch (failure) {
          setError(failure?.message ?? t('error.unknown'))
          onError?.(failure)
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, {
        t,
        title: t('delete.title'),
        onClose,
        footer: [
          h('button', { key: 'cancel', className: 'drn-btn', type: 'button', onClick: onClose }, t('cancel')),
          h('button', {
            key: 'confirm',
            className: 'drn-btn drn-btn-danger',
            type: 'button',
            disabled: busy,
            'data-autofocus': true,
            onClick: () => { void confirm() },
          }, t('delete.confirm')),
        ],
      },
        h('p', { style: { margin: 0 } }, t('delete.body', { name: node.name ?? node.node_id })),
        error === null ? null : h('div', { className: 'drn-notice', 'data-tone': 'error' }, error))
    }

    // ---------------------------------------------------------------- dock UI

    /** Composer-dock pill: connected count, expanding to the live node state. */
    function NodeStatusPill({ t, store, openPanel }) {
      useRetain(store)
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const [open, setOpen] = useState(false)
      const [position, setPosition] = useState(null)
      const anchorRef = useRef(null)
      const popoverRef = useRef(null)
      const panelId = useId()
      const data = snapshot.data
      const paired = pairedNodes(data)
      const online = onlineNodes(data)
      const now = data?.now_ms ?? Date.now()
      const visible = paired.length > 0

      const place = useCallback(() => {
        const anchor = anchorRef.current
        if (!anchor) return
        const rect = anchor.getBoundingClientRect()
        const width = Math.min(372, window.innerWidth - 24)
        const centered = rect.left + rect.width / 2 - width / 2
        const left = Math.max(12, Math.min(centered, window.innerWidth - width - 12))
        const bottom = window.innerHeight - rect.top + 8
        const maxHeight = Math.max(120, rect.top - 20)
        setPosition({ left, bottom, width, maxHeight })
      }, [])

      const toggle = () => {
        if (open) {
          setOpen(false)
          return
        }
        place()
        setOpen(true)
      }

      useLayoutEffect(() => {
        if (!open) {
          setPosition(null)
          return
        }
        place()
      }, [open, place])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = event => {
          const target = event.target
          if (anchorRef.current?.contains(target) === true) return
          if (popoverRef.current?.contains(target) === true) return
          setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            setOpen(false)
            anchorRef.current?.querySelector('button')?.focus?.()
          }
        }
        const onResize = () => place()
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('resize', onResize)
        const popover = popoverRef.current
        popover?.focus?.()
        return () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('resize', onResize)
        }
      }, [open, place])

      if (!visible) return null

      const rows = online.map(node => {
        const meta = [node.os, node.app, terminalText(node)].filter(value => typeof value === 'string' && value.length > 0).join(' · ')
        const warning = compatibilityWarning(t, node)
        const tags = activityTags(t, node)
        return h('div', { className: 'drn-pop-row', key: node.node_id },
          h('span', { className: 'drn-pop-icon' }, h(IconMonitor, { size: 15 })),
          h('div', { className: 'drn-pop-main' },
            h('div', { className: 'drn-pop-name', title: node.name }, node.name ?? node.node_id),
            meta.length > 0 ? h('div', { className: 'drn-pop-meta' }, meta) : null,
            warning === null
              ? null
              : h('div', { className: 'drn-pop-meta', style: { color: 'var(--dsw-alias-label-warning, #b45309)' } }, warning),
            h('div', { className: 'drn-pop-tags' },
              tags.map(tag => h(Tag, { key: tag.label, tone: tag.tone }, tag.label))),
            h('div', { className: 'drn-pop-meta' },
              t('dock.lastActivity', { time: relativeTime(t, node.last_seen_ms, now) }))))
      })

      const popover = open && position !== null
        ? createPortal(h('div', {
          className: 'drn-popover',
          id: panelId,
          role: 'dialog',
          'aria-label': t('dock.title'),
          tabIndex: -1,
          ref: popoverRef,
          style: {
            left: position.left,
            bottom: position.bottom,
            width: position.width,
            maxHeight: position.maxHeight,
            overflowY: 'auto',
          },
        },
          h('div', { className: 'drn-pop-head' },
            h('span', null, t('dock.title')),
            h('span', { className: 'drn-pop-count' }, t('dock.total', { online: online.length, paired: paired.length }))),
          rows.length === 0
            ? h('div', { className: 'drn-pop-empty' }, t('dock.empty'))
            : h('div', { className: 'drn-pop-list' }, rows),
          h('div', { className: 'drn-pop-foot' },
            h('button', {
              className: 'drn-pop-link',
              type: 'button',
              onClick: () => {
                setOpen(false)
                openPanel?.()
              },
            }, t('dock.manage'), h(IconArrowRight, { size: 13 })))),
        document.body)
        : null

      return h(React.Fragment, null,
        h('span', { className: 'drn-dock-anchor', ref: anchorRef },
          h('button', {
            className: 'drn-pill',
            type: 'button',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': open ? panelId : undefined,
            'aria-haspopup': 'dialog',
            onClick: toggle,
          },
            h(IconMonitor, { size: 13, strokeWidth: 1.5 }),
            h('span', { className: 'drn-pill-label' }, t('dock.count', { count: online.length })))),
        popover)
    }


    // ------------------------------------------------------- sidebar terminal

    const TERMINAL_TAB_ID = 'dsh-remote-nodes-terminal'
    const TERMINAL_TAB_KIND = 'remote-nodes-terminal'
    let xtermAssetsPromise = null

    function loadClientScript(src) {
      return new Promise((resolve, reject) => {
        const script = document.createElement('script')
        script.src = src
        script.async = true
        script.onload = () => resolve()
        script.onerror = () => reject(new Error(`failed to load ${src}`))
        document.head.appendChild(script)
      })
    }

    function loadClientStyle(href) {
      return new Promise((resolve, reject) => {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = href
        link.onload = () => resolve()
        link.onerror = () => reject(new Error(`failed to load ${href}`))
        document.head.appendChild(link)
      })
    }

    /** Load the vendored xterm UMD assets once per page. */
    function loadXtermAssets() {
      if (xtermAssetsPromise !== null) return xtermAssetsPromise
      xtermAssetsPromise = (async () => {
        await Promise.all([
          loadClientStyle('/remote-nodes-admin/assets/xterm.css'),
          loadClientScript('/remote-nodes-admin/assets/xterm.js'),
        ])
        await loadClientScript('/remote-nodes-admin/assets/addon-fit.js')
        if (typeof window.Terminal !== 'function') throw new Error('xterm did not expose Terminal')
        const module = window.FitAddon
        if (module === undefined || typeof module.FitAddon !== 'function') throw new Error('xterm addon-fit did not expose FitAddon')
      })().catch(error => {
        xtermAssetsPromise = null
        throw error
      })
      return xtermAssetsPromise
    }

    function bytesToBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
      }
      return btoa(binary)
    }

    function base64ToBytes(value) {
      const binary = atob(value)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      return bytes
    }

    // The node selector belongs to the right-sidebar guide card (the start
    // page), not to the terminal tab chrome. This map remembers the choice per
    // DSH session so the next card click keeps the same node.
    const guideNodeSelections = new Map()

    function getGuideNode(sessionId) {
      return guideNodeSelections.get(sessionId) ?? ''
    }

    function setGuideNode(sessionId, nodeId) {
      if (sessionId.length > 0) guideNodeSelections.set(sessionId, nodeId)
    }

    /** Online nodes in registry order; `ready` means the sidebar terminal capability exists. */
    async function loadOnlineNodes() {
      const response = await fetch('/remote-nodes-admin/state', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const state = await response.json()
      if (!Array.isArray(state.nodes)) return []
      return state.nodes
        .filter(node => node?.online === true)
        .map(node => ({
          id: String(node.node_id ?? ''),
          name: String(node.name ?? node.node_id ?? ''),
          ready: Array.isArray(node.compatibility?.supported_features)
            && node.compatibility.supported_features.includes('terminal.sidebar.v1'),
        }))
        .filter(node => node.id.length > 0)
    }

    /**
     * The "远程终端" card on the right-sidebar start page.
     * The card click opens a terminal with the remembered/default online node;
     * the select beside it lists online nodes and opens the chosen one.
     */
    /** A small terminal glyph matching the native guide card's icon slot. */
    function RemoteTerminalGlyph() {
      return h('svg', { viewBox: '0 0 28 28', width: 26, height: 26, 'aria-hidden': 'true' },
        h('rect', { x: 3.5, y: 5.5, width: 21, height: 17, rx: 3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', {
          d: 'm8.5 10.5 4 4-4 4M15 18.5h4.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /**
     * The "远程终端" card on the right-sidebar start page.
     * It uses the native guide capsule's structure and DSH design tokens: a
     * full-card main button, a 26px glyph slot, title/description, and a
     * chevron menu for online nodes. There is no separate toolbar.
     */
    function RemoteTerminalGuide(props) {
      const { title, description, kind, useTabInfo, t, sessionId } = props
      const tr = typeof t === 'function' ? t : key => key
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const sid = String(sessionId ?? '')
      const rootRef = useRef(null)
      const [nodes, setNodes] = useState([])
      const [selected, setSelected] = useState(() => getGuideNode(sid))
      const [open, setOpen] = useState(false)
      const [error, setError] = useState('')

      useEffect(() => {
        let cancelled = false
        loadOnlineNodes()
          .then(list => {
            if (cancelled) return
            setNodes(list)
            const stored = getGuideNode(sid)
            const chosen = list.find(node => node.id === stored && node.ready)
              ?? list.find(node => node.ready)
            if (chosen !== undefined) {
              setGuideNode(sid, chosen.id)
              setSelected(chosen.id)
            }
          })
          .catch(cause => {
            if (!cancelled) setError(String(cause?.message ?? cause))
          })
        return () => { cancelled = true }
      }, [sid])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = event => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        return () => document.removeEventListener('pointerdown', onPointerDown)
      }, [open])

      const readyNodes = nodes.filter(node => node.ready)
      const selectedNode = nodes.find(node => node.id === selected && node.ready) ?? null

      function openNode(nodeId) {
        if (nodeId.length === 0) return
        const openTab = tabInfo?.tab?.actions?.openTab
        if (typeof openTab !== 'function') return
        setGuideNode(sid, nodeId)
        setSelected(nodeId)
        setOpen(false)
        openTab(TERMINAL_TAB_KIND, { replaceTab: true, params: { nodeId } })
      }

      function openDefault() {
        const chosen = selectedNode ?? readyNodes[0]
        if (chosen !== undefined) openNode(chosen.id)
      }

      const menu = open
        ? h('div', { className: 'drn-term-guide-menu', role: 'menu' },
          nodes.length === 0
            ? h('div', { className: 'drn-term-guide-menu-empty' }, error.length > 0 ? tr('terminal.noNodes') : tr('terminal.loading'))
            : nodes.map(node => h('button', {
              key: node.id,
              type: 'button',
              role: 'menuitem',
              className: 'drn-term-guide-menu-item',
              disabled: !node.ready,
              onClick: () => { if (node.ready) openNode(node.id) },
            },
              h('span', { className: 'drn-term-guide-menu-label' }, node.name),
              node.ready
                ? h('span', { className: 'drn-term-guide-menu-state' }, selected === node.id ? '✓' : '')
                : h('span', { className: 'drn-term-guide-menu-note' }, '1.3.0+'),
            )),
        )
        : null

      return h('div', { className: 'drn-term-guide', ref: rootRef, 'data-sidebar-right-guide-entry': kind },
        h('button', {
          type: 'button',
          className: 'drn-term-guide-main',
          disabled: readyNodes.length === 0,
          'aria-label': String(description ?? title ?? tr('terminal.guideTitle')),
          onClick: openDefault,
        }),
        h('span', { className: 'drn-term-guide-icon', 'aria-hidden': 'true' }, h(RemoteTerminalGlyph)),
        h('span', { className: 'drn-term-guide-text' },
          h('span', { className: 'drn-term-guide-title-row' },
            h('span', { className: 'drn-term-guide-title' }, String(title ?? tr('terminal.guideTitle'))),
            h('button', {
              type: 'button',
              className: 'drn-term-guide-trigger',
              'aria-label': tr('terminal.chooseNode'),
              'aria-haspopup': 'menu',
              'aria-expanded': open,
              onPointerDown: event => event.stopPropagation(),
              onClick: event => {
                event.stopPropagation()
                setOpen(value => !value)
              },
            },
              h('span', { className: 'drn-term-guide-node-name' },
                selectedNode === null ? tr('terminal.chooseNode') : selectedNode.name),
              h('span', { className: 'drn-term-guide-chevron' }, '▾'),
            ),
          ),
          description !== undefined
            ? h('span', { className: 'drn-term-guide-desc' }, String(description))
            : null,
        ),
        menu,
      )
    }
    /**
     * One independent right-sidebar terminal tab.
     * Entering the tab selects the remembered online node, or the first usable
     * online node, and connects immediately. There is deliberately no in-body
     * toolbar: new/fullscreen/close are the DSH sidebar's own controls.
     */
    function RemoteTerminalTab(props) {
      const { sessionId, t, useTabInfo } = props
      const tr = typeof t === 'function' ? t : key => key
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const tabId = String(tabInfo?.tab?.id ?? '')
      const tabParams = tabInfo?.tab?.navigation?.getSnapshot?.()?.params
      const requestedNode = typeof tabParams?.nodeId === 'string' ? tabParams.nodeId : ''
      const [phase, setPhase] = useState('loading')
      const [error, setError] = useState('')
      const [nodesError, setNodesError] = useState('')
      const stageRef = useRef(null)
      const termRef = useRef(null)
      const fitRef = useRef(null)
      const wsRef = useRef(null)
      const terminalIdRef = useRef('')
      const disposedRef = useRef(false)
      const cleanupRef = useRef(null)
      const generationRef = useRef(0)
      const closingRef = useRef(false)
      const connectRef = useRef(null)

      useEffect(() => {
        const stage = stageRef.current
        if (stage === null || typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(() => {
          try { if (fitRef.current !== null) fitRef.current.fit() } catch { /* hidden or disposed */ }
        })
        observer.observe(stage)
        return () => observer.disconnect()
      }, [])

      useEffect(() => () => {
        disposedRef.current = true
        generationRef.current += 1
        if (cleanupRef.current !== null) {
          cleanupRef.current()
          cleanupRef.current = null
        }
      }, [])

      useEffect(() => {
        let cancelled = false
        loadOnlineNodes()
          .then(list => {
            if (cancelled || disposedRef.current) return
            const chosen = list.find(node => node.id === requestedNode && node.ready)
              ?? list.find(node => node.ready)
            if (chosen === undefined) {
              setPhase('noNodes')
              setNodesError(list.length === 0 ? '' : tr('terminal.nodeNeedsUpdate'))
              return
            }
            void connectRef.current?.(chosen.id)
          })
          .catch(cause => {
            if (cancelled || disposedRef.current) return
            setError(String(cause?.message ?? cause))
            setPhase('error')
          })
        return () => { cancelled = true }
      }, [tabId, requestedNode])

      async function connectTo(nodeId) {
        if (disposedRef.current || nodeId.length === 0) return
        if (!sessionId) {
          setError(tr('terminal.noSession'))
          setPhase('error')
          return
        }
        const generation = generationRef.current + 1
        generationRef.current = generation
        closingRef.current = false
        setError('')
        setPhase('loading')
        if (cleanupRef.current !== null) {
          cleanupRef.current()
          cleanupRef.current = null
        }
        try {
          await loadXtermAssets()
          if (disposedRef.current || generation !== generationRef.current) return
          const stage = stageRef.current
          if (stage === null) throw new Error('terminal container is not ready')
          while (stage.firstChild) stage.removeChild(stage.firstChild)
          const TerminalCtor = window.Terminal
          const FitCtor = window.FitAddon?.FitAddon
          const term = new TerminalCtor({
            cursorBlink: true,
            fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
            fontSize: 13,
            lineHeight: 1.15,
            scrollback: 5000,
            theme: {
              background: '#111317',
              foreground: '#d6d8dc',
              cursor: '#d6d8dc',
              selectionBackground: '#3a4250',
            },
          })
          const fit = new FitCtor()
          term.loadAddon(fit)
          term.open(stage)
          try { fit.fit() } catch { /* container may be hidden */ }
          termRef.current = term
          fitRef.current = fit
          const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/remote-nodes-admin/terminal`
          const ws = new WebSocket(url)
          wsRef.current = ws
          const inputSub = term.onData(data => {
            if (ws.readyState !== 1) return
            try {
              ws.send(JSON.stringify({ type: 'input', data_b64: bytesToBase64(new TextEncoder().encode(data)) }))
            } catch { /* socket closed */ }
          })
          const resizeSub = term.onResize(({ cols, rows }) => {
            if (ws.readyState !== 1 || terminalIdRef.current.length === 0) return
            try { ws.send(JSON.stringify({ type: 'resize', cols, rows })) } catch { /* socket closed */ }
          })
          cleanupRef.current = () => {
            inputSub.dispose()
            resizeSub.dispose()
            if (wsRef.current === ws) wsRef.current = null
            try { ws.close() } catch { /* already closed */ }
            if (termRef.current === term) {
              termRef.current = null
              term.dispose()
            }
            if (fitRef.current === fit) {
              fitRef.current = null
              fit.dispose()
            }
            terminalIdRef.current = ''
          }
          ws.onopen = () => {
            if (disposedRef.current || generation !== generationRef.current || wsRef.current !== ws) return
            setPhase('connecting')
            ws.send(JSON.stringify({
              type: 'open',
              node_id: nodeId,
              session_id: String(sessionId),
              cols: term.cols,
              rows: term.rows,
              title: tr('terminal.title'),
            }))
          }
          ws.onmessage = event => {
            if (wsRef.current !== ws || generation !== generationRef.current) return
            let message
            try { message = JSON.parse(String(event.data)) } catch { return }
            if (message === null || typeof message !== 'object') return
            if (message.type === 'ready') {
              terminalIdRef.current = String(message.terminal_id ?? '')
              setPhase('ready')
              try { fit.fit(); term.focus() } catch { /* hidden */ }
            } else if (message.type === 'output' && typeof message.data_b64 === 'string') {
              try { term.write(base64ToBytes(message.data_b64)) } catch { /* bad frame */ }
            } else if (message.type === 'exit') {
              closingRef.current = true
              const close = tabInfo?.tab?.actions?.close
              if (typeof close === 'function') close()
              else setPhase('exited')
            } else if (message.type === 'error') {
              setError(String(message.message ?? message.code ?? 'terminal error'))
              setPhase('error')
            }
          }
          ws.onclose = () => {
            if (closingRef.current || wsRef.current !== ws || disposedRef.current) return
            wsRef.current = null
            setPhase(current => current === 'exited' || current === 'error' ? current : 'disconnected')
          }
          ws.onerror = () => {
            if (wsRef.current !== ws || disposedRef.current) return
            setError('WebSocket connection failed')
            setPhase('error')
          }
          try { fit.fit(); term.focus() } catch { /* hidden */ }
        } catch (cause) {
          if (disposedRef.current || generation !== generationRef.current) return
          setError(String(cause?.message ?? cause))
          setPhase('error')
        }
      }
      connectRef.current = connectTo

      const showOverlay = phase !== 'ready' && phase !== 'exited'
      const overlayText = phase === 'loading' ? tr('terminal.loading')
        : phase === 'connecting' ? tr('terminal.connecting')
        : phase === 'error' ? `${tr('terminal.error')}: ${error}`
        : phase === 'disconnected' ? tr('terminal.disconnected')
        : phase === 'noNodes' ? (nodesError.length > 0 ? nodesError : tr('terminal.noNodes'))
        : null

      return h('div', { className: 'drn-term-root' },
        h('div', { className: 'drn-term-body' },
          h('div', { ref: stageRef, className: 'drn-term-stage' }),
          showOverlay && h('div', { className: 'drn-term-overlay' },
            overlayText !== null ? h('p', null, overlayText) : null,
          ),
        ),
      )
    }

    // ----------------------------------------------------------------- apply

    const STYLE_ID = 'dsh-remote-nodes-style'

    /**
     * Client plugin body.
     * @param {object} ctx - client Cordis context (slots, locale, layout)
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'remote-nodes: locale dictionaries')
      const t = ctx.locale.bind(NS)

      const store = createConsoleStore()

      ctx.effect(() => {
        let element = document.getElementById(STYLE_ID)
        if (element === null) {
          element = document.createElement('style')
          element.id = STYLE_ID
          element.setAttribute('data-dsh-plugin', 'remote-nodes')
          element.textContent = STYLE
          document.head.appendChild(element)
        }
        return () => {
          element?.remove()
        }
      }, 'remote-nodes: stylesheet')

      ctx.effect(() => () => store.dispose(), 'remote-nodes: console store')

      // The `@` menu is an optional Client service: a page without it keeps
      // the panel, the dock and the console store, and simply has no node
      // candidates. Registration and its cleanup live in this effect.
      if (typeof ctx.inject === 'function') ctx.inject(['inputTriggers'], inputCtx => {
        const inputTriggers = inputCtx.inputTriggers ?? inputCtx.get?.('inputTriggers')
        if (inputTriggers === undefined || typeof inputTriggers.registerSource !== 'function') return
        inputCtx.effect(
          () => inputTriggers.registerSource(createNodeSource(t, store)),
          'remote-nodes: @ node source',
        )
      })

      // Left column entry; the same id addresses the main-panel page.
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        label: () => t('sidebar.label'),
      }, PanelIcon))

      // Global management page in the main column.
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ store }),
      }, RemoteNodesPanel))

      // Connection pill below the conversation composer.
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'remote-nodes',
        order: 5,
        locale: NS,
        inject: () => ({
          store,
          openPanel: () => {
            try {
              ctx.layout.selectPanel(PANEL_ID)
            } catch {
              // The panel is not registered in this composition.
            }
          },
        }),
      }, NodeStatusPill))

      // Right-sidebar multi-window terminal tabs. The type registry service is
      // optional so a composition without the sidebar keeps the rest alive.
      if (typeof ctx.inject === 'function') ctx.inject(['sidebarRightTabs'], rightCtx => {
        rightCtx.effect(() => rightCtx.sidebarRightTabs.register({
          id: TERMINAL_TAB_ID,
          kind: TERMINAL_TAB_KIND,
          multiple: true,
          keepMounted: true,
          priority: 'extension',
          title: () => t('terminal.tabTitle'),
          guide: [{
            id: 'new',
            order: 30,
            title: () => t('terminal.guideTitle'),
            description: () => t('terminal.guideDesc'),
          }],
        }), 'remote-nodes: terminal tab type')
      })

      // Slot registrations live at the plugin root, like the native terminal
      // plugin. Nesting them inside the dynamic sidebarRightTabs injection could
      // dispose the tab type together with a rejected guide registration.
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TERMINAL_TAB_ID,
        locale: NS,
        inject: sessionId => ({ sessionId }),
      }, RemoteTerminalTab)), 'remote-nodes: terminal tab body')

      ctx.effect(() => {
        try {
          return ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
            name: 'sidebar.right.tab.guide.entry',
            key: TERMINAL_TAB_ID,
            locale: NS,
            inject: sessionId => ({ sessionId }),
          }, RemoteTerminalGuide))
        } catch (error) {
          console.error?.('remote-nodes: terminal guide entry registration failed', error)
          return () => {}
        }
      }, 'remote-nodes: terminal guide entry')
    }

    // Locale dictionaries and the pure helpers stay reachable for the bundle's
    // own unit test harness; the module system only reads `apply`/`inject`.
    return {
      inject: ['slots', 'locale', 'layout'],
      apply,
      __test: {
        DICT: { zh: ZH, en: EN },
        pairedNodes,
        onlineNodes,
        relativeTime,
        elapsedText,
        countdownText,
        activityTags,
        nodeStatus,
        findNode,
        escapeMentionLabel,
        nodeMention,
        shortNodeId,
        menuNodes,
        nodeMatchesQuery,
        channelUrl,
        createConsoleStore,
        createNodeSource,
        loadOnlineNodes,
      },
    }
  },
})
