import { Menu, type NativeImage, Tray } from 'electron';
import { type ResolvedDesktopLocale, translateDesktop } from '../shared/i18n/index.js';

/** 原生菜单与托盘回调入口的宿主动作；菜单本身不持有任何应用状态。 */
export interface AppMenuActions {
  /** 重新连接 Agent Host（菜单里的「重新连接」）。 */
  recover(): void;
  /** 停止任务并退出。 */
  quit(): void;
}

/** 托盘菜单的宿主动作。 */
export interface TrayMenuActions extends AppMenuActions {
  /** 把主窗口带到用户面前。 */
  show(): void;
}

/**
 * 装配应用级菜单。快捷键只在 macOS 顶栏菜单下生效，其它平台仅保留编辑与视图角色菜单。
 * 前置约束：语言与动作每次同步都整体重建，调用方不需要关心增量更新。
 */
export function setApplicationMenu(lang: ResolvedDesktopLocale, actions: AppMenuActions): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Kapibala',
        submenu: [
          {
            label: translateDesktop(lang, 'menu.reconnect'),
            click: () => actions.recover(),
          },
          {
            label: translateDesktop(lang, 'menu.quit'),
            accelerator: 'CmdOrCtrl+Q',
            click: () => actions.quit(),
          },
        ],
      },
      { role: 'editMenu', label: translateDesktop(lang, 'menu.edit') },
      { role: 'viewMenu', label: translateDesktop(lang, 'menu.view') },
    ]),
  );
}

/** 按当前语言刷新托盘右键菜单；显示入口固定聚焦主窗口，退出入口沿用统一的退出清理流程。 */
export function applyTrayMenu(
  tray: Tray,
  lang: ResolvedDesktopLocale,
  actions: TrayMenuActions,
): void {
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: lang === 'en' ? 'Show Kapibala' : '显示 Kapibala',
        click: () => actions.show(),
      },
      {
        label: lang === 'en' ? 'Stop Tasks and Quit' : '停止任务并退出',
        click: () => actions.quit(),
      },
    ]),
  );
}

/**
 * 创建托盘图标。设计取舍：图标由调用方从品牌图渲染并负责点击聚焦，本函数不绑定任何窗口状态。
 * 失败边界：托盘在无系统托盘的会话中可能创建失败，由调用方捕获并降级为无托盘运行。
 */
export function createTray(icon: NativeImage): Tray {
  const tray = new Tray(icon.resize({ width: 20, height: 20 }));
  tray.setToolTip('Kapibala');
  return tray;
}
