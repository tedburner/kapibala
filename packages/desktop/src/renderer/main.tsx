import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import {
  FaultProbe,
  RendererErrorBoundary,
  reportRendererDiagnosticError,
} from './error-boundary.js';
import { RemoteWindowApp } from './remote/RemoteWindowApp.js';
import './styles/index.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
// 平台标记在首帧前写入，驱动 macOS 红绿灯让位、拖拽区与字体回退，避免布局闪动。
document.documentElement.dataset.platform = navigator.userAgent.includes('Mac OS X')
  ? 'darwin'
  : navigator.userAgent.includes('Windows')
    ? 'win32'
    : 'linux';

/**
 * 远程窗口与主窗口共用同一份渲染产物，靠入口参数分流：
 * 远程窗口只注入专用 preload，因此即便强行进入本地分支也拿不到控制面 API。
 */
const remoteHost = new URLSearchParams(window.location.search).get('remoteHost');

window.addEventListener('error', (event) => {
  reportRendererDiagnosticError({
    source: 'uncaught-error',
    error: event.error ?? new Error('WindowError'),
  });
});

window.addEventListener('unhandledrejection', (event) => {
  reportRendererDiagnosticError({
    source: 'unhandled-rejection',
    error: event.reason,
  });
});

createRoot(root, {
  // 边界之外的未捕获渲染错误（如边界自身故障）至少保留结构化报告，不静默白屏。
  onUncaughtError(error) {
    console.error('[kapibala] 渲染层未捕获异常', error);
    reportRendererDiagnosticError({
      source: 'uncaught-error',
      error,
    });
  },
}).render(
  <RendererErrorBoundary>
    <FaultProbe />
    {remoteHost ? <RemoteWindowApp /> : <App />}
  </RendererErrorBoundary>,
);
