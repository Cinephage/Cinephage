/**
 * Indexer Definition System
 *
 * Provides loading and factory functionality for indexer definitions.
 *
 * ARCHITECTURE NOTE: Use IndexerManager.getUnifiedDefinitions() instead of
 * DefinitionLoader directly. The DefinitionLoader is deprecated and will be
 * removed in a future version. All definition loading should go through
 * IndexerManager to ensure consistent initialization and caching.
 */

// Types
export type {
	IndexerDefinition,
	SettingField,
	SettingFieldType,
	CategoryMapping,
	DefinitionSource,
	UIDefinitionSetting,
	UIIndexerDefinition
} from './types';

export {
	getRequiredSettings,
	requiresAuth,
	toUIDefinition,
	yamlToUnifiedDefinition
} from './types';

// YAML Definition Loader (primary loader - used by IndexerManager)
export {
	YamlDefinitionLoader,
	getYamlDefinitionLoader,
	type DefinitionLoadResult
} from './YamlDefinitionLoader';

// YAML Indexer Factory
export { YamlIndexerFactory } from './YamlIndexerFactory';
