/** Public surface of the config manager (component 10). */

export {
  APP_DIR_NAME,
  CONFIG_DIR_ENV,
  currentPlatform,
  resolveConfigPaths,
  type ConfigPathOptions,
} from "./paths.js";
export {
  CLIENT_CONFIG_KEYS,
  clientConfigSchema,
  defaultClientConfig,
  parseClientConfig,
  toAppConfig,
  type ClientConfig,
  type ClientConfigKey,
  type ConfigOrigin,
} from "./schema.js";
export {
  ConfigManager,
  createConfigManager,
  createNodeConfigFs,
  getConfig,
  loadConfig,
  resetConfigCache,
  saveConfig,
  type ConfigFs,
  type ConfigManagerOptions,
  type ConfigOrigins,
} from "./manager.js";
