const { mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod, AndroidConfig } = require('expo/config-plugins');

/**
 * Android 调试模板会覆盖主清单的明文开关。最低 API 24，可用网络安全配置统一约束全部变体。
 * 仅调试包允许 Metro 的本机与模拟器回环地址，动态局域网地址必须经过原生模块。
 */
module.exports = function withLanPolicy(config) {
  const manifest = withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app.$['android:networkSecurityConfig'] = '@xml/kapibala_network';
    return mod;
  });
  return withDangerousMod(manifest, [
    'android',
    async (mod) => {
      for (const variant of ['main', 'debug', 'debugOptimized']) {
        const directory = path.join(
          mod.modRequest.platformProjectRoot,
          'app',
          'src',
          variant,
          'res',
          'xml',
        );
        await mkdir(directory, { recursive: true });
        const local =
          variant === 'main'
            ? ''
            : `
  <domain-config cleartextTrafficPermitted="true">
    <domain>localhost</domain>
    <domain>127.0.0.1</domain>
    <domain>10.0.2.2</domain>
  </domain-config>`;
        await writeFile(
          path.join(directory, 'kapibala_network.xml'),
          `<network-security-config>
  <base-config cleartextTrafficPermitted="false" />${local}
</network-security-config>
`,
        );
      }
      return mod;
    },
  ]);
};
