import { registerRootComponent } from 'expo';
import { App } from './src/App';

// 移动端入口只做一件事：注册前台根组件；配对记录、密钥与连接都由 src 目录负责。
registerRootComponent(App);
