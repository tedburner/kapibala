const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');

// 协议包不在本应用的 node_modules 里，而是通过 file: 依赖安装；这里额外监视仓库内源码目录，
// 让 `pnpm --filter @kiturone/kapibala-protocol build` 之后的 dist 变更能被 Metro 看到。
const projectRoot = __dirname;
const repositoryRoot = path.resolve(projectRoot, '../..');
const config = getDefaultConfig(projectRoot);

config.watchFolders = [
  path.join(repositoryRoot, 'packages/protocol'),
  path.join(repositoryRoot, 'packages/client'),
  path.join(repositoryRoot, 'node_modules'),
];
config.resolver.unstable_enableSymlinks = true;
config.resolver.unstable_enablePackageExports = true;
config.resolver.nodeModulesPaths = [
  path.join(projectRoot, 'node_modules'),
  path.join(repositoryRoot, 'packages/protocol/node_modules'),
  path.join(repositoryRoot, 'packages/client/node_modules'),
  path.join(repositoryRoot, 'node_modules'),
];

module.exports = config;
