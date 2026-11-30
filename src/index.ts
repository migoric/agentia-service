/**
 * 包入口：**只导出，不执行**。
 *
 * `package.json` 的 `main` / `exports` 不能指向 `main.js` —— 那个文件末尾就是
 * `main().catch(...)`，是一段会监听端口的进程入口。指向它的话，使用者写
 * `import { assembleService } from '@migor/agentia-service'` 会在自己的进程里顺手
 * 起一个服务器：端口被占、测试进程不退出、CI 卡在最后一步，都从这里来。
 * 进程入口放 `bin`，公共 API 放这里，两件事分开。
 *
 * 只导出**装配一个服务**所需的东西：配置、装配、注册表读视图。协议路由、
 * 意图队列、store 实现属于实现细节 —— 使用者要换的是 agent 与提示词，不是在
 * 进程内改路由表。
 */

export {
  type AgentEntry,
  type AgentPromptInfo,
  INTENT_ID,
  Registry,
  RegistryError,
  type ReloadSummary,
} from './agents/registry.js';
export { type Assembled, type AssembleOptions, assembleService } from './assemble.js';
export {
  type AgentSelection,
  type ApiKeyEntry,
  type AuthConfig,
  ConfigError,
  expandEnv,
  type IntentConfig,
  loadConfig,
  parseConfig,
  type ServiceConfig,
} from './config.js';
export type { ServiceContext } from './server/context.js';
export type { Stores } from './store/index.js';
